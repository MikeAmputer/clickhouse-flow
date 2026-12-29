/**
 * Turns the results of all files into one report: `report.json` with every difference, and `report.md` for people.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const comparedStatuses = ['equal', 'folded', 'flagged', 'silent'];
const kindTitles = {
	view: 'Views',
	select: '`SELECT`',
	insert: '`INSERT ... SELECT`',
	create: '`CREATE TABLE ... AS SELECT`',
	explain: '`EXPLAIN SELECT`',
};
const shownFiles = 25;
const shownReasons = 15;
const shownText = 220;

const countBy = (items, read) => {
	const counts = {};

	items.forEach((item) => {
		const key = read(item);

		counts[key] = (counts[key] ?? 0) + 1;
	});

	return counts;
};

const groupBy = (items, read) =>
	[...Map.groupBy(items, read)].sort(([, first], [, second]) => second.length - first.length);

const number = (value = 0) => value.toLocaleString('en-US');
const percent = (part, whole) => (whole ? `${((100 * part) / whole).toFixed(1)}%` : '-');
const hideDatabase = (text) => text.replaceAll(/\blineage_\d+(?=[._\b\\"'`]|$)\.?/g, '');
const shorten = (text) => {
	const line = hideDatabase(text).replaceAll(/\s+/g, ' ').trim();

	return line.length > shownText ? `${line.slice(0, shownText)}...` : line;
};
const code = (text) => `\`${shorten(text).replaceAll('`', "'").replaceAll('|', '\\|')}\``;
const table = (titles, rows) =>
	[titles, titles.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');

export const summarize = ({ results, losses, failures }, run) => {
	const checks = results.flatMap(({ file, checks: own }) => own.map((check) => ({ file, ...check })));

	return {
		run,
		counts: Object.fromEntries(
			groupBy(checks, ({ kind }) => kind).map(([kind, own]) => [kind, countBy(own, ({ status }) => status)]),
		),
		statements: results.reduce((sum, { statements }) => sum + statements, 0),
		files: results.map(({ file }) => file).sort(),
		blocked: results.flatMap(({ file, blocked }) => blocked.map((statement) => ({ file, statement }))),
		losses,
		failures,
		problems: checks.filter(({ status }) => !['equal', 'folded', 'expected', 'repeated'].includes(status)),
	};
};

export const isFailed = ({ failures, problems }) =>
	failures.some(({ failure }) => !failure) || problems.some(({ status }) => status === 'crashed');

const sumCounts = (counts) => {
	const total = {};

	Object.values(counts).forEach((own) =>
		Object.entries(own).forEach(([status, count]) => {
			total[status] = (total[status] ?? 0) + count;
		}),
	);

	return total;
};

const countCompared = (own) => comparedStatuses.reduce((sum, status) => sum + (own[status] ?? 0), 0);

const describeResult = (counts) => {
	const describeRow = (title, own) => {
		const compared = countCompared(own);

		return [
			title,
			number(compared),
			`${number(own.equal)} (${percent(own.equal ?? 0, compared)})`,
			number(own.folded),
			number(own.flagged),
			`${number(own.silent)} (${percent(own.silent ?? 0, compared)})`,
		];
	};
	const kinds = Object.keys(kindTitles).filter((kind) => counts[kind]);

	return table(
		['Queries', 'Compared', 'Equal', 'Server shows only a value', 'Different, with a gap', 'Different, without a gap'],
		[...kinds.map((kind) => describeRow(kindTitles[kind], counts[kind])), describeRow('**All**', sumCounts(counts))],
	);
};

const describeCoverage = ({ run, counts, statements, files, failures, blocked, losses }) => {
	const total = sumCounts(counts);
	const notRead = Object.entries(run.notRead).map(([extension, count]) => `${number(count)} \`.${extension}\``);

	return table(
		['', 'Count'],
		[
			['Files checked', `${number(files.length)} of ${number(run.chosenFiles)} chosen, ${number(run.allFiles)} in all`],
			['Statements in them', number(statements)],
			['Queries compared', number(countCompared(total))],
			['Same query again, with the same tables', number(total.repeated)],
			['Has to fail, as the test says', number(total.expected)],
			['Skipped, the server refused them', number(total.refused)],
			['Not read completely by our parser', number(total.notParsed)],
			['Errors in our resolver', number(total.crashed)],
			['Statements that took too long', number(blocked.length)],
			['Statements that stopped the server', number(losses.length)],
			['Files that could not be finished', number(failures.length)],
			['Files left out by `exceptions.json`', number(run.leftOut.length)],
			['Other kinds of tests, not read', notRead.join(', ')],
		],
	);
};

const describeSources = (column) =>
	column
		? `${column.name}: ${column.sources.map(([key, transform]) => `${JSON.parse(key).join('.')} (${transform})`).join(', ') || 'nothing'}`
		: 'no such column';

const describeInfluences = (own, other) =>
	own
		.filter((key) => !other.includes(key))
		.map((key) => {
			const [owner, column, kind] = JSON.parse(key);

			return `${owner}.${column} (${kind})`;
		})
		.join(', ') || 'nothing more';

const describeDifference = ({ difference, columns, wrong, influences }) => {
	if (difference === 'number of columns') {
		return [`${columns.server} columns`, `${columns.app} columns`];
	}

	return difference === 'influences'
		? [describeInfluences(influences.server, influences.app), describeInfluences(influences.app, influences.server)]
		: [describeSources(wrong.server), describeSources(wrong.app)];
};

const describeProblems = (problems) =>
	groupBy(problems, ({ difference }) => difference)
		.map(([difference, own]) => {
			const files = groupBy(own, ({ file }) => file);
			const rows = files.slice(0, shownFiles).map(([file, inFile]) => {
				const [server, app] = describeDifference(inFile[0]);

				return [inFile.length, file, code(inFile[0].sql), code(server), code(app)];
			});
			const rest =
				files.length > shownFiles ? `\n\n${files.length - shownFiles} more files are in \`report.json\`.` : '';

			return `### Different ${difference}: ${number(own.length)} in ${number(files.length)} files\n\n${table(['Count', 'File', 'Example', 'Server', 'We'], rows)}${rest}`;
		})
		.join('\n\n');

const describeReasons = (problems) =>
	table(
		['Count', 'Reason', 'File', 'Example'],
		groupBy(problems, ({ reason }) => reason ?? 'unknown')
			.slice(0, shownReasons)
			.map(([reason, own]) => [number(own.length), reason, own[0].file, code(own[0].message ?? own[0].sql)]),
	);

const describeList = (items) =>
	items
		.slice(0, shownFiles)
		.map(
			({ file, statement, message, failure }) =>
				`- ${file}: ${code(statement ?? message)}${failure ? `, ${failure}` : ''}`,
		)
		.join('\n');

const keyOf = ({ file, kind, sql, status }) => `${file} ${kind} ${status} ${hideDatabase(sql)}`;
const isDifference = ({ status }) => ['flagged', 'silent', 'crashed', 'notParsed'].includes(status);

const findChanges = (summary, baselineFile) => {
	const baseline = JSON.parse(readFileSync(baselineFile, 'utf8'));
	const known = new Set(baseline.files);
	const own = new Set(summary.files);
	const now = summary.problems.filter((problem) => isDifference(problem) && known.has(problem.file));
	const before = baseline.problems.filter((problem) => isDifference(problem) && own.has(problem.file));
	const nowKeys = new Set(now.map(keyOf));
	const beforeKeys = new Set(before.map(keyOf));

	return {
		baseline,
		added: now.filter((problem) => !beforeKeys.has(keyOf(problem))),
		removed: before.filter((problem) => !nowKeys.has(keyOf(problem))),
		same: now.filter((problem) => beforeKeys.has(keyOf(problem))),
	};
};

const findUnfinished = ({ failures, losses, blocked }) => [...failures, ...losses, ...blocked].map(({ file }) => file);

export const rerunChoices = {
	unfinished: findUnfinished,
	new: (report, baselineFile) => findChanges(report, baselineFile).added.map(({ file }) => file),
	different: ({ problems }) =>
		problems.filter(({ status }) => ['silent', 'crashed'].includes(status)).map(({ file }) => file),
};

const describeChanges = (summary, baselineFile) => {
	const { baseline, added, removed, same } = findChanges(summary, baselineFile);
	const list = (problems) =>
		problems
			.slice(0, shownFiles)
			.map(({ file, status, sql }) => `- ${status}, ${file}: ${code(sql)}`)
			.join('\n');

	return [
		`## Changes since the baseline\n\nCompared with ${path.basename(baselineFile)} of ${baseline.run.app}, in the files that both have.`,
		`**New differences: ${number(added.length)}**`,
		list(added),
		`**Gone: ${number(removed.length)}**`,
		list(removed),
		`**The same as before: ${number(same.length)}**`,
	]
		.filter(Boolean)
		.join('\n\n');
};

export const describeReport = (summary, baselineFile) => {
	const { run, counts, problems, losses, blocked, failures } = summary;
	const only = (status) => problems.filter((problem) => problem.status === status);
	const section = (title, items, describe) => (items.length > 0 ? `## ${title}\n\n${describe(items)}` : '');

	return [
		'# Column lineage compared with ClickHouse',
		[
			`- ClickHouse ${run.version}, tests of ${run.checkout}`,
			`- ch-flow ${run.app}`,
			`- Sample ${run.sample}, seed ${run.seed}${run.only ? `, only files with "${run.only}"` : ''}${run.rerun ? `, again: ${run.rerun}` : ''}`,
			`- ${run.seconds} s on ${run.servers} servers with ${run.cores} cores in all, ${run.parallelFiles} files at a time on each`,
		].join('\n'),
		`## Result\n\n${describeResult(counts)}`,
		`## What was covered\n\n${describeCoverage(summary)}`,
		baselineFile ? describeChanges(summary, baselineFile) : '',
		section('Errors in our resolver', only('crashed'), describeReasons),
		section('Differences without a gap', only('silent'), describeProblems),
		section('Differences with a gap', only('flagged'), describeProblems),
		section('Skipped queries, and why the server refused them', only('refused'), describeReasons),
		section('Queries that our parser could not read', only('notParsed'), (own) =>
			describeList(own.map(({ file, sql }) => ({ file, statement: sql }))),
		),
		section('Statements that stopped the server, and how', losses, describeList),
		section('Statements that took too long', blocked, describeList),
		section('Files that could not be finished', failures, describeList),
		section('Files left out by `exceptions.json`', run.leftOut, (own) =>
			own.map(({ file, reason }) => `- ${file}: ${reason}`).join('\n'),
		),
	]
		.filter(Boolean)
		.join('\n\n')
		.concat('\n');
};

const describeShortly = (summary, baselineFile) => {
	const unfinished = [...new Set(findUnfinished(summary))];
	const { added, removed, same } = baselineFile ? findChanges(summary, baselineFile) : {};

	return [
		baselineFile
			? `Differences: ${number(added.length)} new, ${number(same.length)} the same as in the baseline, ${number(removed.length)} gone`
			: '',
		unfinished.length > 0 ? `Not finished, or only in part: ${unfinished.join(', ')}` : '',
	]
		.filter(Boolean)
		.join('\n');
};

export const writeReport = (summary, directory, baselineFile) => {
	const text = describeReport(summary, baselineFile);

	mkdirSync(directory, { recursive: true });
	writeFileSync(path.join(directory, 'report.json'), JSON.stringify(summary, null, 1));
	writeFileSync(path.join(directory, 'report.md'), text);

	return [describeResult(summary.counts), describeShortly(summary, baselineFile)].filter(Boolean).join('\n\n');
};
