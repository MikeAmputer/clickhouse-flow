/**
 * The command line of a test that compares ch-flow with a real ClickHouse server on the queries of ClickHouse's own tests.
 * It reads the options, starts the servers, shows the progress and writes the report.
 *
 * A test gives its folder, with the reports in `reports`, and:
 *
 *   checkModule  URL of a module with `checkFile(server, job, progress)`, and maybe `prepare(server)` for a new server
 *   appPaths     the code of the app that it tests, to say in the report if it has changes
 *   summarize    makes one object from the results of all files
 *   isFailed     says if this object has an error of the app
 *   writeReport  writes it to a folder and returns the short result for the console
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { runPool } from './pool.mjs';
import { memoryPerServer, readDockerResources, removeAbandonedServers, removeServers } from './server.mjs';
import { findTests, testsDirectory } from './tests.mjs';

const root = path.resolve(import.meta.dirname, '../../..');
const parallelFiles = 8;
const coresPerServer = 4;
const usableMemory = 0.8;
const progressInterval = 5000;

const refuse = (message) => {
	console.error(message);
	process.exit(1);
};

const readOptions = (directory) => {
	try {
		return parseArgs({
			allowPositionals: true,
			options: {
				sample: { type: 'string', default: '1' },
				seed: { type: 'string', default: '1' },
				only: { type: 'string' },
				servers: { type: 'string' },
				image: { type: 'string', default: 'clickhouse/clickhouse-server:26.12' },
				output: { type: 'string', default: path.join(directory, 'reports') },
				baseline: { type: 'string' },
			},
		});
	} catch (error) {
		return refuse(error.message);
	}
};

const checkOptions = ({ values, positionals }, directory) => {
	const readme = path.relative(process.cwd(), path.join(directory, 'README.md'));

	if (positionals.length !== 1) {
		refuse(`Give the path to a checkout of ClickHouse. All options are in ${readme}`);
	}

	if (!(Number(values.sample) > 0 && Number(values.sample) <= 1)) {
		refuse('--sample must be a number above 0 and up to 1');
	}

	if (values.servers !== undefined && !/^[1-9]\d*$/.test(values.servers)) {
		refuse('--servers must be a whole number above 0');
	}

	if (values.baseline !== undefined && !existsSync(values.baseline)) {
		refuse(`${values.baseline} was not found: --baseline must be a report.json of an earlier run`);
	}

	if (!existsSync(path.join(positionals[0], testsDirectory))) {
		refuse(`${path.resolve(positionals[0])} is not a checkout of ClickHouse: it has no ${testsDirectory}`);
	}
};

const git = (directory, ...parameters) =>
	execFileSync('git', ['-C', directory, ...parameters], { encoding: 'utf8' }).trim();

const describeCommit = (directory, ...changedPaths) => {
	const commit = git(directory, 'log', '-1', '--format=%h of %cs');
	const isChanged = changedPaths.length > 0 && git(directory, 'status', '--porcelain', '--', ...changedPaths) !== '';

	return isChanged ? `${commit}, with changes that are not committed` : commit;
};

const chooseServers = async () => {
	const { memory, cores } = await readDockerResources();

	return Math.max(
		1,
		Math.min(Math.floor((memory * usableMemory) / memoryPerServer), Math.floor(cores / coresPerServer)),
	);
};

const createProgress = (all, readSeconds) => {
	let shownAt = 0;

	return (done, current) => {
		if (Date.now() - shownAt < progressInterval) {
			return;
		}

		const left = all - done;
		const isEnding = current.length > 0 && left <= current.length;
		const time = `about ${Math.round((readSeconds() / done) * left)} s left`;

		shownAt = Date.now();
		console.log(`${readSeconds()} s: ${done} of ${all} files, ${isEnding ? `last ones: ${current.join(', ')}` : time}`);
	};
};

const stop = async (exitCode) => {
	await removeServers((owner) => owner === process.pid).catch(() => null);
	process.exit(exitCode);
};

export const runTest = async ({ directory, checkModule, appPaths, summarize, isFailed, writeReport }) => {
	const options = readOptions(directory);

	checkOptions(options, directory);

	const { values, positionals } = options;
	const checkout = path.resolve(positionals[0]);
	const sample = Number(values.sample);
	const tests = findTests(checkout, { sample, seed: values.seed, only: values.only });

	if (tests.files.length === 0) {
		refuse('No test files match --only and --sample');
	}

	const startedAt = Date.now();
	const readSeconds = () => Math.round((Date.now() - startedAt) / 1000);
	let version = '';

	process.on('SIGINT', () => stop(130));
	process.on('SIGTERM', () => stop(143));

	try {
		await removeAbandonedServers();

		const servers = Math.min(Number(values.servers ?? (await chooseServers())), tests.files.length);

		console.log(`Checking ${tests.files.length} of ${tests.all} files on ${servers} servers`);

		const found = await runPool(tests.files, {
			checkModule,
			servers,
			parallelFiles,
			image: values.image,
			checkout,
			dataSets: tests.dataSets,
			onStart: (own) => {
				version = own;
			},
			onProgress: createProgress(tests.files.length, readSeconds),
			onLoss: ({ file, statement, failure }) =>
				console.log(`${readSeconds()} s: a server stopped (${failure}) at ${file}: ${statement.slice(0, 100)}`),
		});
		const summary = summarize(found, {
			version,
			checkout: describeCommit(checkout),
			app: describeCommit(root, ...appPaths),
			sample,
			seed: values.seed,
			only: values.only,
			seconds: readSeconds(),
			servers,
			parallelFiles,
			chosenFiles: tests.files.length,
			allFiles: tests.all,
			notRead: tests.notRead,
		});

		console.log(`\n${writeReport(summary, values.output, values.baseline)}\n`);
		console.log(`${summary.run.seconds} s. The full report is ${path.join(values.output, 'report.md')}`);
		await stop(isFailed(summary) ? 1 : 0);
	} catch (error) {
		console.error(error);
		await stop(1);
	}
};
