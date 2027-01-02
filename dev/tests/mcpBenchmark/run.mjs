import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ask } from './agent.mjs';
import { grade } from './grade.mjs';
import { readSessions } from './questions.mjs';
import { createReport } from './report.mjs';
import { setups } from './setups.mjs';

const { values } = parseArgs({
	options: {
		model: { type: 'string', default: 'claude-sonnet-5-6' },
		effort: { type: 'string', default: 'high' },
		only: { type: 'string' },
		setups: { type: 'string', default: Object.keys(setups).join(',') },
		repeat: { type: 'string', default: '1' },
		claude: { type: 'string', default: process.env.CLAUDE_CODE_EXECPATH ?? 'claude' },
		output: { type: 'string', default: path.join(import.meta.dirname, 'reports', 'latest') },
	},
});

const sessions = await readSessions();
const runsFile = path.join(values.output, 'runs.jsonl');

async function readRuns() {
	const text = await readFile(runsFile, 'utf8').catch(() => '');

	return text
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

async function checkServers(names) {
	for (const url of new Set(names.flatMap((name) => setups[name].health))) {
		const isReachable = await fetch(url).then(
			() => true,
			() => false,
		);

		if (!isReachable) {
			throw new Error(`Nothing answers at ${url}. Start the containers, see README.md`);
		}
	}
}

function chooseSessions() {
	const words = values.only?.split(',');
	const isNamed = ({ id, category, questions }, word) =>
		word === id || word === category || questions.some((question) => word === question.id);
	const unknown = words?.find((word) => !sessions.some((session) => isNamed(session, word)));

	if (unknown !== undefined) {
		const categories = [...new Set(sessions.map(({ category }) => category))];

		throw new Error(`Unknown question ${unknown}. Use a name from questions.json or one of: ${categories.join(', ')}`);
	}

	return sessions.filter((session) => !words || words.some((word) => isNamed(session, word)));
}

function createPlan(chosen, names) {
	return Array.from({ length: Number(values.repeat) }, (_, repeat) =>
		chosen.flatMap((session, index) =>
			names
				.map((_, offset) => names[(index + repeat + offset) % names.length])
				.filter((setup) => !session.cannotAnswer.includes(setup))
				.map((setup) => ({ session, setup, repeat })),
		),
	).flat();
}

function createRuns({ session, setup, repeat }, results) {
	return results.map((result, index) => {
		const question = session.questions[index];

		return {
			question: question.id,
			category: session.category,
			...(session.isChain && { chain: session.id, position: index + 1 }),
			setup,
			repeat,
			effort: values.effort,
			...grade(question, result.reply),
			...result,
		};
	});
}

const names = values.setups.split(',');
const unknown = names.find((name) => !(name in setups));

if (unknown !== undefined) {
	throw new Error(`Unknown setup ${unknown}. Use ${Object.keys(setups).join(', ')}`);
}

const chosen = chooseSessions();

await checkServers(names);
await mkdir(values.output, { recursive: true });

const runs = await readRuns();
const isDone = ({ session, setup, repeat }) =>
	session.questions.every(({ id }) =>
		runs.some((run) => run.question === id && run.setup === setup && run.repeat === repeat),
	);
const plan = createPlan(chosen, names).filter((job) => !isDone(job));
const total = plan.reduce((sum, { session }) => sum + session.questions.length, 0);

console.log(`${total} questions to ask in ${plan.length} sessions, ${runs.length} done before`);

for (const name of names) {
	const skipped = chosen.filter(({ cannotAnswer }) => cannotAnswer.includes(name)).map(({ id }) => id);

	if (skipped.length > 0) {
		console.log(`${name} is not asked, because it cannot read rows: ${skipped.join(', ')}`);
	}
}

let asked = 0;

for (const job of plan) {
	const { session, setup } = job;
	const results = await ask(setups[setup], session.questions, values);
	const failed = results.find((result) => result.failed);

	if (failed) {
		console.error(`Stopped: ${failed.reply || failed.errors || 'Claude Code gave no result'}`);

		if (session.isChain) {
			console.error(`The chain ${session.id} is not saved for ${setup}. It is asked again from its first question`);
		}

		process.exitCode = 1;
		break;
	}

	const added = createRuns(job, results);

	runs.push(...added);
	await appendFile(runsFile, added.map((run) => `${JSON.stringify(run)}\n`).join(''));

	for (const run of added) {
		asked += 1;
		console.log(
			`${asked}/${total} ${run.chain ? `${run.chain} ${run.position}: ` : ''}${run.question} ${setup}: ` +
				`${run.correct ? 'correct' : 'WRONG'}, ${(run.ms / 1000).toFixed(1)} s, ` +
				`${run.calls.length} calls in ${run.rounds} rounds, ${run.tokens.total} tokens`,
		);
	}
}

if (runs.length > 0) {
	await writeFile(path.join(values.output, 'report.md'), createReport(runs, sessions));
	console.log(`Report: ${path.join(values.output, 'report.md')}`);
}
