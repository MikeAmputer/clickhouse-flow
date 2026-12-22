/**
 * Projections in the list of a CREATE TABLE statement, as ClickHouse stores it:
 *
 *   CREATE TABLE db.name (`column` Type, PROJECTION name (SELECT ...) [WITH SETTINGS (...)], ...) ENGINE = ...
 *   CREATE TABLE db.name (`column` Type, PROJECTION name INDEX expression TYPE type, ...) ENGINE = ...
 *
 * The query of a projection is what its parentheses hold. Without parentheses it is all that follows the name.
 */

import { findClosingParenthesis, isName, isSymbol, isWord, splitArguments, tokenize, type SourceToken } from './ChDdl';
import { unquote } from './ChQuoting';

export type ChProjection = {
	name: string;
	query: string;
	options: string;
};

export function extractProjections(createCommand: string): ChProjection[] {
	const tokens: SourceToken[] = tokenize(createCommand);
	const listStart: number = tokens.findIndex((token) => isSymbol(token, '('));

	if (listStart === -1) {
		return [];
	}

	return splitArguments(tokens, listStart).flatMap(({ start, end }): ChProjection[] => {
		const name: SourceToken | undefined = tokens[start + 1];

		if (!isWord(tokens[start], 'PROJECTION') || !isName(name) || start + 2 >= end) {
			return [];
		}

		const bodyStart: number = start + 2;
		const listEnd: number = tokens[end - 1].end;
		const isParenthesized: boolean = isSymbol(tokens[bodyStart], '(');
		const close: number = isParenthesized ? findClosingParenthesis(tokens, bodyStart) : -1;

		return [
			{
				name: name.kind === 'identifier' ? unquote(createCommand.slice(name.start, name.end)) : name.value,
				query: isParenthesized
					? createCommand.slice(tokens[bodyStart].end, tokens[close].start).trim()
					: createCommand.slice(tokens[bodyStart].start, listEnd),
				options: isParenthesized ? createCommand.slice(tokens[close].end, listEnd).trim() : '',
			},
		];
	});
}
