/**
 * Compares how the parser of the app and the server read one statement.
 *
 *   equal    the same facts, see facts.mjs
 *   flagged  the parser could not read a part of the text, and says so in `unreadable`, or it returned nothing
 *   silent   the parser says that it has read everything, but a fact differs. These are the mistakes
 *   crashed  the parser threw an error
 *
 * The server turns each `|>` of a query into a subquery and repeats its WITH there, so the facts that depend on the number
 * of subqueries are not compared for such a query.
 *
 * It also writes some calls in another way: `EXTRACT(YEAR FROM x)` becomes `toYear(x)`, and `x < ANY (SELECT ...)`
 * becomes `x < (SELECT max(...) ...)`. The names of functions are not compared for a text with such a call.
 */
import { parseCreate, parseCreateFunction, parseSelectQuery } from '../shared/source.mjs';
import { describeOurTree, describeServerTree } from './facts.mjs';

const parsers = {
	table: parseCreate,
	view: parseCreate,
	materialized: parseCreate,
	dictionary: parseCreate,
	function: parseCreateFunction,
};

const pipeFacts = new Set(['tables', 'commonTables', 'clauses', 'aliases']);

const rewrittenCallRegex = new RegExp(
	[
		/\bextract\s*\(\s*\w+\s+from\b/,
		/\b(date_?part|(date|timestamp)_?(add|sub))\s*\(/,
		/(=|<|>|~|\*|\bto|like|\bregexp|\bfrom)\s*(any|some|all)\s*\(/,
		/\bat\s+local\b/,
	]
		.map(({ source }) => source)
		.join('|'),
	'i',
);

const listMissing = (own, other) => own.filter((value) => !other.includes(value)).join(', ');

export const compareStatement = (kind, text, tree) => {
	let parsed;

	try {
		parsed = (parsers[kind] ?? parseSelectQuery)(text);
	} catch (error) {
		return { status: 'crashed', reason: error.message, message: String(error.stack).slice(0, 300) };
	}

	if (!parsed || parsed.unreadable.length > 0) {
		const parts = parsed?.unreadable.map(({ start, end }) => text.slice(start, end)) ?? ['everything'];

		return {
			status: 'flagged',
			difference: 'text that we cannot read',
			server: '',
			app: parts.join(' … ').slice(0, 300),
		};
	}

	const theirs = describeServerTree(tree);
	const ours = describeOurTree(parsed.value);
	const hasPipes = JSON.stringify(parsed.value).includes('"pipes":[{');
	const isCompared = (name) =>
		!(hasPipes && pipeFacts.has(name)) && !(name === 'functions' && rewrittenCallRegex.test(text));
	const facts = Object.keys(theirs).filter(isCompared);
	const difference = facts.find((name) => theirs[name].join('\n') !== ours[name].join('\n'));

	return difference
		? {
				status: 'silent',
				difference,
				server: listMissing(theirs[difference], ours[difference]) || `${theirs[difference].length} in all`,
				app: listMissing(ours[difference], theirs[difference]) || `${ours[difference].length} in all`,
			}
		: { status: 'equal' };
};
