import { setups } from './setups.mjs';

const categoryTitles = {
	lookup: 'Look up a fact',
	usages: 'Find what uses a table or column',
	lineage: 'Follow data between tables',
	columns: 'Follow data between columns',
	effects: 'Find what adds or removes rows',
	comparison: 'Compare two databases',
	stats: 'Size of tables',
	data: 'Read rows',
	investigation: 'Find a problem in the data',
	human: 'Asked the way people write',
	hard: 'Several steps or a wrong assumption',
};

const metrics = [
	{ title: 'Time', read: ({ ms }) => ms / 1000, format: (value) => `${value.toFixed(1)} s` },
	{ title: 'Estimated cost', read: ({ costUsd }) => costUsd, format: (value) => `$${value.toFixed(4)}` },
	{ title: 'Tool calls', read: ({ calls }) => calls.length, format: formatShort },
	{ title: 'Rounds of calls', read: ({ rounds }) => rounds, format: formatShort },
	{ title: 'SQL queries on the server', read: ({ serverQueries }) => serverQueries, format: formatShort },
	{ title: 'Tokens', read: ({ tokens }) => tokens.total, format: formatCount },
	{ title: '– read from the cache', read: ({ tokens }) => tokens.cacheRead, format: formatCount, isDetail: true },
	{ title: '– new text', read: ({ tokens }) => tokens.input + tokens.cacheWrite, format: formatCount, isDetail: true },
	{ title: '– written by the model', read: ({ tokens }) => tokens.output, format: formatCount, isDetail: true },
	{ title: 'Tokens before the first call', read: ({ steps }) => steps[0]?.contextTokens ?? 0, format: formatCount },
];
const [time, cost, calls, , , tokens] = metrics;

const explanations = [
	['Correct', 'The answer has exactly the expected names or the expected value'],
	['Time', 'From the question to the full answer, including the model'],
	['Estimated cost', 'What the tokens would cost over the API. A Claude plan is not billed for it'],
	['Tool calls', 'Every MCP request or `curl` command'],
	['Rounds of calls', 'Calls that the agent makes at the same time count as one round'],
	['SQL queries on the server', 'All queries that reached ClickHouse, also those that an MCP server sends on its own'],
	['Tokens', 'Added up over all steps. Each step sends the whole conversation again, mostly from the cheap cache'],
	[
		'Tokens before the first call',
		'Instructions, descriptions of the tools and the question. In a chain also all before',
	],
];

function formatShort(value) {
	return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function formatCount(value) {
	return Math.round(value).toLocaleString('en-US');
}

function average(runs, read) {
	return runs.reduce((sum, run) => sum + read(run), 0) / runs.length;
}

function countCorrect(runs) {
	return runs.filter(({ correct }) => correct).length;
}

function createTable(titles, rows) {
	return [titles, titles.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');
}

function formatNames(values) {
	if (Array.isArray(values) && values.length === 0) {
		return 'nothing';
	}

	return [values]
		.flat()
		.map((value) => `\`${value}\``)
		.join(', ');
}

function markBest(groups, { read, format, isDetail = false }) {
	const values = groups.map((runs) => (runs.length === 0 ? Infinity : average(runs, read)));
	const asked = values.filter((value) => value !== Infinity).map(format);
	const best = format(Math.min(...values));
	const isMarked = !isDetail && new Set(asked).size > 1;

	return values.map((value) => {
		if (value === Infinity) {
			return '–';
		}

		return isMarked && format(value) === best ? `**${format(value)}**` : format(value);
	});
}

function groupBySetup(runs, names) {
	return names.map((name) => runs.filter(({ setup }) => setup === name));
}

function createSummary(runs, names) {
	const groups = groupBySetup(runs, names);

	return createTable(
		['Average for one question', ...names],
		[
			['Correct', ...groups.map((own) => (own.length === 0 ? '–' : `${countCorrect(own)} of ${own.length}`))],
			...metrics.map((metric) => [metric.title, ...markBest(groups, metric)]),
		],
	);
}

function createCategoryTable(runs, categories, names, metric) {
	return createTable(
		[metric.title, ...names],
		categories.map((category) => [
			categoryTitles[category] ?? category,
			...markBest(
				groupBySetup(
					runs.filter((run) => run.category === category),
					names,
				),
				metric,
			),
		]),
	);
}

function describeCalls(runs) {
	const counts = new Map();

	for (const name of runs.flatMap(({ calls }) => calls.map((call) => call.name))) {
		const short = name
			.replace(/^mcp__/, '')
			.replace('__', ': ')
			.replace('Bash', 'curl');

		counts.set(short, (counts.get(short) ?? 0) + 1);
	}

	return [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(', ');
}

function describeMistakes(runs) {
	const parts = [
		['missing', runs.flatMap(({ missing }) => missing)],
		['wrong', runs.flatMap(({ wrong }) => wrong)],
	];

	return parts
		.filter(([, values]) => values.length > 0)
		.map(([title, values]) => `${title}: ${formatNames([...new Set(values)])}`)
		.join('; ');
}

function describeResult(runs) {
	const correct = countCorrect(runs);

	if (correct === runs.length) {
		return 'yes';
	}

	return [runs.length === 1 ? '**no**' : `**${correct} of ${runs.length}**`, describeMistakes(runs)].join(', ');
}

function createQuestion({ id, question, expected, cannotAnswer = [] }, number, runs, names) {
	const rows = names
		.map((name) => [name, runs.filter((run) => run.question === id && run.setup === name)])
		.filter(([, own]) => own.length > 0)
		.map(([name, own]) => [
			name,
			describeResult(own),
			time.format(average(own, time.read)),
			cost.format(average(own, cost.read)),
			formatShort(average(own, ({ calls }) => calls.length)),
			formatShort(average(own, ({ rounds }) => rounds)),
			tokens.format(average(own, tokens.read)),
			describeCalls(own),
		]);
	const skipped = names.filter((name) => cannotAnswer.includes(name));

	return [
		`#### ${number}. ${question}`,
		`Expected: ${formatNames(expected)}. Name of the question: \`${id}\`.`,
		createTable(['Setup', 'Correct', 'Time', 'Cost', 'Calls', 'Rounds', 'Tokens', 'Tools used'], rows),
		...(skipped.length > 0 ? [`Not asked: ${skipped.join(', ')}, which cannot read rows.`] : []),
	];
}

function createMistakes(runs, questions) {
	const mistakes = runs.filter(({ correct }) => !correct);

	if (mistakes.length === 0) {
		return ['All answers were correct.'];
	}

	return [
		createTable(
			['Question', 'Setup', 'What was wrong'],
			mistakes.map((run) => [
				[
					...(run.chain ? [`\`${run.chain}\` ${run.position}:`] : []),
					questions.find(({ id }) => id === run.question).question,
				].join(' '),
				run.setup,
				run.given === null ? 'No answer in the expected form' : describeMistakes([run]),
			]),
		),
	];
}

function createChainTable(runs, names, metric) {
	const positions = [...new Set(runs.map(({ position }) => position))].sort((first, second) => first - second);

	return createTable(
		[metric.title, ...names],
		positions.map((position) => [
			`Question ${position}`,
			...markBest(
				groupBySetup(
					runs.filter((run) => run.position === position),
					names,
				),
				metric,
			),
		]),
	);
}

function countCorrectChains(runs) {
	const chains = [...Map.groupBy(runs, ({ chain, repeat }) => `${chain} ${repeat}`).values()];

	return chains.length === 0
		? '–'
		: `${chains.filter((own) => countCorrect(own) === own.length).length} of ${chains.length}`;
}

function createChainResult(runs, names) {
	if (runs.length === 0) {
		return [];
	}

	return [
		'## Chains',
		'Each chain is one session: the agent remembers its questions and answers before. Chains are not in the tables above.',
		createSummary(runs, names),
		createTable(['', ...names], [['Chains without a mistake', ...groupBySetup(runs, names).map(countCorrectChains)]]),
		'### By place in the chain',
		...[time, cost, calls, tokens].map((metric) => createChainTable(runs, names, metric)),
	];
}

export function createReport(allRuns, allSessions) {
	const sessions = allSessions.filter((session) =>
		session.questions.some(({ id }) => allRuns.some(({ question }) => question === id)),
	);
	const questions = sessions.flatMap((session) =>
		session.questions.map((question) => ({ ...question, cannotAnswer: session.cannotAnswer, session })),
	);
	const runs = allRuns.filter(({ question }) => questions.some(({ id }) => id === question));
	const names = Object.keys(setups).filter((name) => runs.some(({ setup }) => setup === name));
	const single = questions.filter(({ session }) => !session.isChain);
	const chains = sessions.filter(({ isChain }) => isChain);
	const categories = [...new Set(single.map(({ session }) => session.category))];
	const countRuns = (id, name) => runs.filter(({ question, setup }) => question === id && setup === name).length;
	const isShared = ({ id }) => new Set(names.map((name) => countRuns(id, name))).size === 1;
	const shared = single.filter(isShared);
	const sharedInChains = questions.filter((question) => question.session.isChain && isShared(question));
	const models = [...new Set(runs.map(({ model, effort }) => `${model} with ${effort} effort`))];
	const findRuns = (chosen) => runs.filter(({ question }) => chosen.some(({ id }) => id === question));
	const describe = (question) => createQuestion(question, questions.indexOf(question) + 1, runs, names);

	return [
		'# How well can an agent answer questions about ClickHouse?',
		`${models.join(', ')}. ${questions.length} questions, ${runs.length} answers.`,
		createTable(
			['Setup', 'What the agent can use'],
			names.map((name) => [name, setups[name].description]),
		),
		...(single.length === 0
			? []
			: [
					'## Result',
					...(shared.length === 0
						? ['No question was asked to all setups, so there is no total.']
						: [
								`Questions that were asked to all setups: ${shared.length} of ${single.length}. The best value of each row is bold.`,
								createSummary(findRuns(shared), names),
							]),
					'### By kind of question',
					...[time, cost, tokens].map((metric) => createCategoryTable(findRuns(single), categories, names, metric)),
				]),
		...createChainResult(findRuns(sharedInChains), names),
		'## Wrong answers',
		...createMistakes(runs, questions),
		'## All questions',
		...categories.flatMap((category) => [
			`### ${categoryTitles[category] ?? category}`,
			...single.filter(({ session }) => session.category === category).flatMap(describe),
		]),
		...chains.flatMap((chain) => [
			`### Chain \`${chain.id}\``,
			...questions.filter(({ session }) => session === chain).flatMap(describe),
		]),
		'## What the numbers mean',
		createTable(['Value', 'Meaning'], explanations),
		'',
	].join('\n\n');
}
