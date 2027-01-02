/**
 * A ClickHouse server in a container of its own, for one worker. It has limited memory, cannot look up hosts outside, and
 * listens only on this computer. `renew` replaces it with a fresh one: some tests crash the server, because the checkout
 * has tests for errors that the version of the server still has. While it writes its last log, a crashed server refuses all
 * queries for some seconds, which must not count as an answer.
 *
 * A statement that cannot be stopped may hold a lock that every `CREATE` and `DROP` needs. Such a server is lost too.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import { splitStatements } from './statements.mjs';

const runFile = promisify(execFile);
const label = 'ch-flow.dev-test';
const configs = ['clusters.xml', 'named_collection.xml', 'graphite.xml'];
const startAttempts = 150;
const pingTimeout = 2500;
const watchDelay = 1500;
const stopTimeout = 4000;
const memoryText = '(total) memory limit exceeded';
const lostServerTexts = ['shutting down due to a fatal error', memoryText];
const storageRegex = /\bSETTINGS\b[^]*$/;
const errorCodeRegex = /\(([A-Z][A-Z\d_]+)\)/g;

export const memoryPerServer = 3;

export class ServerLostError extends Error {}

export class StatementTimeoutError extends Error {}

export class ClickHouseError extends Error {
	constructor(text) {
		super(text);
		this.code = [...text.matchAll(errorCodeRegex)].at(-1)?.[1] ?? 'UNKNOWN';
	}
}

export const parseRows = (text) =>
	text
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line));

const docker = async (...parameters) => (await runFile('docker', parameters)).stdout.trim();

const readLogs = async (container) => {
	const { stdout, stderr } = await runFile('docker', ['logs', '--tail', '40', container]);

	return [stdout, stderr]
		.join('\n')
		.split('\n')
		.filter((line) => line.includes('<Error>'))
		.join('\n')
		.slice(-1500);
};

export const readDockerResources = async () => {
	const [memory, cores] = (await docker('info', '--format', '{{.MemTotal}} {{.NCPU}}')).split(' ').map(Number);

	return { memory: memory / 2 ** 30, cores };
};

const isRunning = (id) => {
	try {
		return process.kill(id, 0);
	} catch {
		return false;
	}
};

export const removeServers = async (canRemove) => {
	const containers = (
		await docker('ps', '-a', '--filter', `label=${label}`, '--format', `{{.ID}} {{.Label "${label}"}}`)
	)
		.split('\n')
		.filter(Boolean)
		.map((line) => line.split(' '))
		.filter(([, owner]) => canRemove(Number(owner)));

	if (containers.length > 0) {
		await docker('rm', '-f', '-v', ...containers.map(([id]) => id));
	}
};

export const removeAbandonedServers = () => removeServers((owner) => !isRunning(owner));

export const createServer = ({ image, checkout, dataSets, coresPerServer }) => {
	const mount = (file, target) => ['-v', `${file}:/etc/clickhouse-server/${target}:ro`];
	const mounts = [
		...mount(path.join(import.meta.dirname, 'server.xml'), 'config.d/dev-test.xml'),
		...mount(path.join(import.meta.dirname, 'users.xml'), 'users.d/dev-test.xml'),
		...configs
			.map((name) => [path.join(checkout, 'tests/config/config.d', name), name])
			.filter(([file]) => existsSync(file))
			.flatMap(([file, name]) => mount(file, `config.d/${name}`)),
	];
	let container = null;
	let url = '';
	let ownFailure = null;

	const request = async (sql, parameters, signal) => {
		const response = await fetch(`${url}/?${new URLSearchParams(parameters)}`, { method: 'POST', body: sql, signal });

		return { isOk: response.ok, text: await response.text() };
	};

	const ping = () => request('SELECT 1', {}, AbortSignal.timeout(pingTimeout)).catch(() => null);

	const isAlive = async () => {
		for (let attempt = 0; attempt < 3; attempt++) {
			const answer = await ping();

			if (answer) {
				return answer.isOk;
			}

			await sleep(300);
		}

		return false;
	};

	const watch = async (request) => {
		await sleep(watchDelay, null, { signal: request.signal, ref: false });

		while (await isAlive()) {
			await sleep(watchDelay, null, { signal: request.signal, ref: false });
		}

		request.abort();
	};

	const send = async (sql, parameters = {}, timeout = 12_000) => {
		const watched = new AbortController();
		const signal = AbortSignal.any([watched.signal, AbortSignal.timeout(timeout)]);
		let answer;

		watch(watched).catch(() => null);

		try {
			answer = await request(sql, parameters, signal);
		} catch (error) {
			if (watched.signal.aborted || !(await isAlive())) {
				throw new ServerLostError(sql.slice(0, 200));
			}

			if (error.name === 'TimeoutError') {
				throw new StatementTimeoutError(sql.slice(0, 200));
			}

			answer = await request(sql, parameters, AbortSignal.timeout(timeout)).catch(() => {
				throw new ServerLostError(sql.slice(0, 200));
			});
		} finally {
			watched.abort();
		}

		const { isOk, text } = answer;

		if (!isOk && lostServerTexts.some((lost) => text.includes(lost))) {
			ownFailure ??= text.includes(memoryText) ? 'out of memory' : null;
			throw new ServerLostError(sql.slice(0, 200));
		}

		if (!isOk || /^Code: \d+/m.test(text.slice(-2000))) {
			throw new ClickHouseError(text.slice(-1500));
		}

		return text;
	};

	const stopStatement = async (id) => {
		try {
			await send(`KILL QUERY WHERE query_id = '${id}' SYNC`, {}, stopTimeout);
		} catch (error) {
			if (error instanceof StatementTimeoutError) {
				ownFailure ??= 'stuck';
				throw new ServerLostError(id);
			}

			throw error;
		}
	};

	const remove = async () => {
		if (container) {
			await docker('rm', '-f', '-v', container).catch(() => null);
			container = null;
		}
	};

	const warmUp = async () => {
		await send('CREATE DATABASE IF NOT EXISTS datasets');
		await send('CREATE DATABASE IF NOT EXISTS test');

		if (dataSets) {
			for (const { text } of splitStatements(readFileSync(dataSets, 'utf8'))) {
				await send(text.replace(storageRegex, ''));
			}

			await send('CREATE TABLE test.hits AS datasets.hits_v1');
			await send('CREATE TABLE test.visits AS datasets.visits_v1');
		}

		await send('SYSTEM FLUSH LOGS', {}, 60_000);
	};

	const renew = async () => {
		await remove();
		ownFailure = null;

		const cpu = coresPerServer ? ['--cpus', String(coresPerServer)] : [];
		const limits = ['--memory', `${memoryPerServer}g`, '--memory-swap', `${memoryPerServer}g`, '--dns', '127.0.0.1'];
		const owner = ['--label', `${label}=${process.pid}`];
		const access = ['-e', 'CLICKHOUSE_SKIP_USER_SETUP=1', '-p', '127.0.0.1::8123'];

		container = await docker('run', '-d', ...cpu, ...limits, ...owner, ...access, ...mounts, image);
		url = `http://${(await docker('port', container, '8123')).split('\n')[0]}`;

		for (let attempt = 0; !(await ping())?.isOk; attempt++) {
			const state = await docker('inspect', container, '--format', '{{.State.Status}}');

			if (attempt >= startAttempts || state !== 'running') {
				throw new Error(`The server did not start: ${await readLogs(container)}`);
			}

			await sleep(200);
		}

		await warmUp();
	};

	const readFailure = async () => {
		const isKilled = await docker('inspect', container, '--format', '{{.State.OOMKilled}}').catch(() => 'false');

		return ownFailure ?? (isKilled === 'true' ? 'out of memory' : 'crash');
	};

	return { send, stopStatement, renew, remove, readFailure };
};
