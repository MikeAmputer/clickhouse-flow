/**
 * What the report of this test shows. See ../shared/report.mjs for the rest.
 */
import { createReport } from '../shared/report.mjs';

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

export const report = createReport({
	title: 'Column lineage compared with ClickHouse',
	unit: 'Queries',
	kindTitles: {
		view: 'Views',
		select: '`SELECT`',
		insert: '`INSERT ... SELECT`',
		create: '`CREATE TABLE ... AS SELECT`',
		explain: '`EXPLAIN SELECT`',
	},
	resultTitles: {
		folded: 'Server shows only a value',
		flagged: 'Different, with a gap',
		silent: 'Different, without a gap',
	},
	countTitles: {
		repeated: 'Same query again, with the same tables',
		expected: 'Has to fail, as the test says',
		refused: 'Skipped, the server refused them',
		notParsed: 'Not read completely by our parser',
		crashed: 'Errors in our resolver',
	},
	sections: [
		['crashed', 'Errors in our resolver', 'reasons'],
		['silent', 'Differences without a gap', 'differences'],
		['flagged', 'Differences with a gap', 'differences'],
		['refused', 'Skipped queries, and why the server refused them', 'reasons'],
		['notParsed', 'Queries that our parser could not read', 'list'],
	],
	describeDifference,
	hide: (text) => text.replaceAll(/\blineage_\d+(?=[._\b\\"'`]|$)\.?/g, ''),
});
