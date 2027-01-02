/**
 * Asks the questions of one session to a new headless Claude Code, one after another, and measures each of them.
 *
 * The agent runs in an empty folder, without settings, memory and CLAUDE.md, because this repository has the answers.
 * The query log of the server is cleared first, because it has the queries of the agents before and of the migrations.
 *
 * Claude Code gives the time and the tokens of one question, but the cost and the time of the model since the start of
 * the session. The values of the questions before are subtracted from these, and from the number of SQL queries.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { describeFormat } from './grade.mjs';
import { admin, clickhouseUrl } from './setups.mjs';

const keptVariables = [
	'ANTHROPIC_API_KEY',
	'CLAUDE_CODE_OAUTH_TOKEN',
	'CLAUDE_CONFIG_DIR',
	'CLAUDE_CODE_GIT_BASH_PATH',
];
const timeoutMs = 10 * 60_000;

function createEnvironment() {
	const kept = Object.entries(process.env).filter(
		([name]) => keptVariables.includes(name) || !/^(CLAUDE|ANTHROPIC|MCP_|ENABLE_)/.test(name),
	);
	const gateway = process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_BASE_URL;

	return {
		...Object.fromEntries(kept),
		...(gateway ? { ANTHROPIC_BASE_URL: gateway } : {}),
		ENABLE_TOOL_SEARCH: 'false',
		CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
		DISABLE_AUTOUPDATER: '1',
	};
}

function createArguments(setup, { model, effort }) {
	const systemPrompt = [
		'You answer questions about a ClickHouse server.',
		setup.access,
		'You can only read. Find out the answer on the server and do not guess. Nobody can answer questions back.',
	].join(' ');

	return [
		'--print',
		...['--input-format', 'stream-json'],
		...['--output-format', 'stream-json', '--verbose'],
		...['--model', model],
		...['--effort', effort],
		...['--system-prompt', systemPrompt],
		...['--mcp-config', JSON.stringify({ mcpServers: setup.mcpServers }), '--strict-mcp-config'],
		...['--tools', setup.builtInTools],
		...['--allowedTools', setup.allowedTools],
		...['--permission-mode', 'dontAsk'],
		...['--setting-sources', ''],
		'--disable-slash-commands',
		'--no-session-persistence',
	];
}

function readLength(content) {
	return typeof content === 'string'
		? content.length
		: (content ?? []).reduce((sum, part) => sum + (part.text?.length ?? 0), 0);
}

function readTokens(usage = {}) {
	const tokens = {
		input: usage.input_tokens ?? 0,
		cacheWrite: usage.cache_creation_input_tokens ?? 0,
		cacheRead: usage.cache_read_input_tokens ?? 0,
		output: usage.output_tokens ?? 0,
	};

	return { ...tokens, total: Object.values(tokens).reduce((sum, count) => sum + count, 0) };
}

function collectSteps(events) {
	const messages = Map.groupBy(
		events.filter(({ type }) => type === 'assistant').map(({ message }) => message),
		({ id }) => id,
	);

	return [...messages.values()].map((parts) => {
		const { input, cacheWrite, cacheRead } = readTokens(parts.at(-1).usage);
		const calls = parts.flatMap(({ content }) => content).filter(({ type }) => type === 'tool_use');

		return { contextTokens: input + cacheWrite + cacheRead, calls: new Set(calls.map(({ id }) => id)).size };
	});
}

function collect(events) {
	const init = events.find(({ type, subtype }) => type === 'system' && subtype === 'init');
	const result = events.findLast(({ type }) => type === 'result');
	const parts = (type) => events.filter((event) => event.type === type).flatMap(({ message }) => message.content);
	const calls = new Map(
		parts('assistant')
			.filter(({ type }) => type === 'tool_use')
			.map(({ id, name, input }) => [id, { name, input }]),
	);
	const results = parts('user').filter((part) => part.type === 'tool_result');
	const steps = collectSteps(events);

	return {
		model: init?.model,
		tools: init?.tools,
		servers: init?.mcp_servers,
		ms: result?.duration_ms,
		apiMs: result?.duration_api_ms,
		costUsd: result?.total_cost_usd,
		tokens: readTokens(result?.usage),
		steps,
		rounds: steps.filter((step) => step.calls > 0).length,
		calls: [...calls.values()],
		failedCalls: results.filter(({ is_error }) => is_error).length,
		deniedCalls: (result?.permission_denials ?? []).filter(({ tool_use_id }) => calls.has(tool_use_id)).length,
		resultCharacters: results.reduce((sum, { content }) => sum + readLength(content), 0),
		reply: result?.result ?? '',
		failed: result === undefined || result.is_error === true,
	};
}

export async function runAdminQuery(query, parameters = {}) {
	const search = new URLSearchParams({
		...admin,
		...Object.fromEntries(Object.entries(parameters).map(([name, value]) => [`param_${name}`, value])),
	});
	const response = await fetch(`${clickhouseUrl}/?${search}`, { method: 'POST', body: query });
	const text = await response.text();

	if (!response.ok) {
		throw new Error(text);
	}

	return text.trim();
}

async function clearQueryLog() {
	await runAdminQuery('SYSTEM FLUSH LOGS query_log');
	await runAdminQuery('TRUNCATE TABLE IF EXISTS system.query_log');
}

async function countQueries(users) {
	await runAdminQuery('SYSTEM FLUSH LOGS query_log');

	return Number(
		await runAdminQuery(
			`SELECT count() FROM system.query_log
			WHERE has({users:Array(String)}, user) AND is_initial_query AND type != 'QueryStart'`,
			{ users: `['${users.join("','")}']` },
		),
	);
}

async function readTurn(lines) {
	const events = [];

	while (events.at(-1)?.type !== 'result') {
		const { value, done } = await lines.next();

		if (done) {
			break;
		}

		if (value.startsWith('{')) {
			events.push(JSON.parse(value));
		}
	}

	return events;
}

function createMessage({ question, answer }) {
	const content = [{ type: 'text', text: `${question}\n\n${describeFormat(answer)}` }];

	return `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`;
}

export async function ask(setup, questions, options) {
	const folder = await mkdtemp(path.join(tmpdir(), 'mcp-benchmark-'));

	await clearQueryLog();

	const results = [];
	const before = { apiMs: 0, costUsd: 0, serverQueries: 0 };
	let errors = '';

	try {
		const child = spawn(options.claude, createArguments(setup, options), {
			cwd: folder,
			env: createEnvironment(),
			timeout: timeoutMs * questions.length,
			windowsHide: true,
		});
		const closed = new Promise((resolve) => child.on('close', resolve));
		const failedStart = new Promise((_, reject) => child.on('error', reject));
		const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();

		child.stderr.on('data', (data) => (errors += data));
		child.stdin.on('error', (error) => (errors += error.message));

		for (const question of questions) {
			child.stdin.write(createMessage(question));

			const events = await Promise.race([readTurn(lines), failedStart]);
			const serverQueries = await countQueries(setup.users);
			const result = { ...collect(events), errors: errors.trim(), serverQueries };

			results.push({
				...result,
				...Object.fromEntries(Object.entries(before).map(([name, value]) => [name, result[name] - value])),
			});

			if (result.failed) {
				break;
			}

			Object.keys(before).forEach((name) => (before[name] = result[name]));
		}

		child.stdin.end();
		await closed;

		return results;
	} finally {
		await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
}
