/**
 * Turns the results of all files into one report: `report.json` with every difference, and `report.md` for people.
 *
 * Every check has a `kind`, a `status` and, if it is a problem, its `sql`. All tests share these statuses:
 *
 *   equal      the same as on the server
 *   flagged    different, and the app says itself that it does not know something
 *   silent     different, and the app does not say so. These are the mistakes
 *   crashed    the app threw an error
 *   refused    the server refused it
 *   expected   the server refused it, and the test says that it has to
 *   repeated   the same as before in this file, so not checked again
 *
 * A test may have more of them. It gives:
 *
 *   title         the first line
 *   unit          what is compared, for the head of the table
 *   kindTitles    a row of the result for each kind
 *   resultTitles  a column of the result for each status that counts as compared, after `equal`
 *   countTitles   a row of the coverage for other statuses
 *   sections      the lists below, as [status, title, how to show them]: `differences`, `reasons` or `list`
 *   describeDifference  what the server and what we say about a problem
 *   hide          removes from a text what differs between two runs, such as the name of a database
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const statusesWithoutProblem = ['equal', 'folded', 'expected', 'repeated'];
const differenceStatuses = ['flagged', 'silent', 'crashed', 'notParsed'];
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
const percent = (part, whole) => {
	if (!whole) {
		return '-';
	}

	const value = ((100 * part) / whole).toFixed(1);

	if (value === '100.0' && part < whole) {
		return '99.9%';
	}

	return value === '0.0' && part > 0 ? 'under 0.1%' : `${value}%`;
};
const table = (titles, rows) =>
	[titles, titles.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');

const sumCounts = (counts) => {
	const total = {};

	Object.values(counts).forEach((own) =>
		Object.entries(own).forEach(([status, count]) => {
			total[status] = (total[status] ?? 0) + count;
		}),
	);

	return total;
};

const summarize = ({ results, losses, failures }, run) => {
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
		problems: checks.filter(({ status }) => !statusesWithoutProblem.includes(status)),
	};
};

const isFailed = ({ failures, problems }) =>
	failures.some(({ failure }) => !failure) || problems.some(({ status }) => status === 'crashed');

const findUnfinished = ({ failures, losses, blocked }) => [...failures, ...losses, ...blocked].map(({ file }) => file);

export const createReport = ({
	title,
	unit,
	kindTitles,
	resultTitles,
	countTitles,
	sections,
	describeDifference,
	hide = (text) => text,
}) => {
	const shorten = (text) => {
		const line = hide(text).replaceAll(/\s+/g, ' ').trim();

		return line.length > shownText ? `${line.slice(0, shownText)}...` : line;
	};
	const code = (text) => `\`${shorten(text).replaceAll('`', "'").replaceAll('|', '\\|')}\``;

	const countCompared = (own) =>
		['equal', ...Object.keys(resultTitles)].reduce((sum, status) => sum + (own[status] ?? 0), 0);

	const describeResult = (counts) => {
		const describeRow = (rowTitle, own) => {
			const compared = countCompared(own);
			const withPercent = (count = 0) => `${number(count)} (${percent(count, compared)})`;

			return [
				rowTitle,
				number(compared),
				withPercent(own.equal),
				...Object.keys(resultTitles).map((status) =>
					status === 'silent' ? withPercent(own[status]) : number(own[status]),
				),
			];
		};
		const kinds = Object.keys(kindTitles).filter((kind) => counts[kind]);

		return table(
			[unit, 'Compared', 'Equal', ...Object.values(resultTitles)],
			[...kinds.map((kind) => describeRow(kindTitles[kind], counts[kind])), describeRow('**All**', sumCounts(counts))],
		);
	};

	const describeCoverage = ({ run, counts, statements, files, failures, blocked, losses }) => {
		const total = sumCounts(counts);
		const notRead = Object.entries(run.notRead).map(([extension, count]) => `${number(count)} \`.${extension}\``);

		return table(
			['', 'Count'],
			[
				[
					'Files checked',
					`${number(files.length)} of ${number(run.chosenFiles)} chosen, ${number(run.allFiles)} in all`,
				],
				['Statements in them', number(statements)],
				[`${unit} compared`, number(countCompared(total))],
				...Object.entries(countTitles).map(([status, rowTitle]) => [rowTitle, number(total[status])]),
				['Statements that took too long', number(blocked.length)],
				['Statements that stopped the server', number(losses.length)],
				['Files that could not be finished', number(failures.length)],
				['Files left out by `exceptions.json`', number(run.leftOut.length)],
				['Other kinds of tests, not read', notRead.join(', ')],
			],
		);
	};

	const describeDifferences = (problems) =>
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
				({ file, sql, statement = sql, message, failure }) =>
					`- ${file}: ${code(statement ?? message)}${failure ? `, ${failure}` : ''}`,
			)
			.join('\n');

	const keyOf = ({ file, kind, sql, status }) => `${file} ${kind} ${status} ${hide(sql)}`;

	const findChanges = (summary, baselineFile) => {
		const baseline = JSON.parse(readFileSync(baselineFile, 'utf8'));
		const known = new Set(baseline.files);
		const own = new Set(summary.files);
		const isDifference = ({ status }) => differenceStatuses.includes(status);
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

	const describeReport = (summary, baselineFile) => {
		const { run, counts, problems, losses, blocked, failures } = summary;
		const describers = { differences: describeDifferences, reasons: describeReasons, list: describeList };
		const section = (sectionTitle, items, describe) =>
			items.length > 0 ? `## ${sectionTitle}\n\n${describe(items)}` : '';

		return [
			`# ${title}`,
			[
				`- ClickHouse ${run.version}, tests of ${run.checkout}`,
				`- ch-flow ${run.app}`,
				`- Sample ${run.sample}, seed ${run.seed}${run.only ? `, only files with "${run.only}"` : ''}${run.rerun ? `, again: ${run.rerun}` : ''}`,
				`- ${run.seconds} s on ${run.servers} servers with ${run.cores} cores in all, ${run.parallelFiles} files at a time on each`,
			].join('\n'),
			`## Result\n\n${describeResult(counts)}`,
			`## What was covered\n\n${describeCoverage(summary)}`,
			baselineFile ? describeChanges(summary, baselineFile) : '',
			...sections.map(([status, sectionTitle, describer]) =>
				section(
					sectionTitle,
					problems.filter((problem) => problem.status === status),
					describers[describer],
				),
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
			unfinished.length > 0
				? `Not finished, or only in part: ${unfinished.slice(0, shownFiles).join(', ')}${unfinished.length > shownFiles ? `, and ${unfinished.length - shownFiles} more` : ''}`
				: '',
		]
			.filter(Boolean)
			.join('\n');
	};

	const writeReport = (summary, directory, baselineFile) => {
		const text = describeReport(summary, baselineFile);

		mkdirSync(directory, { recursive: true });
		writeFileSync(path.join(directory, 'report.json'), JSON.stringify(summary, null, 1));
		writeFileSync(path.join(directory, 'report.md'), text);

		return [describeResult(summary.counts), describeShortly(summary, baselineFile)].filter(Boolean).join('\n\n');
	};

	const rerunChoices = {
		unfinished: findUnfinished,
		new: (report, baselineFile) => findChanges(report, baselineFile).added.map(({ file }) => file),
		different: ({ problems }) =>
			problems.filter(({ status }) => ['silent', 'crashed'].includes(status)).map(({ file }) => file),
	};

	return { summarize, isFailed, writeReport, rerunChoices };
};
