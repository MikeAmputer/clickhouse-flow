/**
 * What the report of this test shows. See ../shared/report.mjs for the rest.
 */
import { createReport } from '../shared/report.mjs';

const kinds = {
	table: 'Tables',
	view: 'Views',
	materialized: 'Materialized views',
	dictionary: 'Dictionaries',
	function: 'Functions',
	select: '`SELECT`',
	insert: '`INSERT ... SELECT`',
	explain: '`EXPLAIN SELECT`',
	create: '`REPLACE ... AS SELECT`',
};
const forms = { formatted: 'as the server writes them', written: 'as written in the test' };

export const report = createReport({
	title: 'Parser compared with ClickHouse',
	unit: 'Statements',
	kindTitles: Object.fromEntries(
		Object.entries(forms).flatMap(([form, formTitle]) =>
			Object.entries(kinds).map(([kind, title]) => [`${form} ${kind}`, `${title}, ${formTitle}`]),
		),
	),
	resultTitles: { flagged: 'Not read completely', silent: 'Read differently' },
	countTitles: {
		repeated: 'Same statement again in a file',
		expected: 'Has to fail, as the test says',
		refused: 'Skipped, the server refused them',
		crashed: 'Errors in our parser',
	},
	sections: [
		['crashed', 'Errors in our parser', 'reasons'],
		['silent', 'Read differently', 'differences'],
		['flagged', 'Not read completely', 'differences'],
		['refused', 'Skipped statements, and why the server refused them', 'reasons'],
	],
	describeDifference: ({ server, app }) => [server, app],
});
