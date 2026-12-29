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
	const facts = Object.keys(theirs).filter((name) => !(parsed.value.pipes?.length > 0 && pipeFacts.has(name)));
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
