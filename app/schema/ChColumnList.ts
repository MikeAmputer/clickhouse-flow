/**
 * The column list of a CREATE statement, as ClickHouse stores it:
 *
 *   CREATE TABLE db.name (`column` Type DEFAULT ..., `nested` Nested(field Type, ...), INDEX name ...) ENGINE = ...
 *   CREATE MATERIALIZED VIEW db.name TO db.target (`column` Type, ...) AS SELECT ...
 *
 * Names of columns are always quoted with backticks, which tells them from indexes, projections and constraints.
 * Names of Nested fields are quoted only when they have to be.
 */

import { blankQuoted, unquote } from './ChQuoting';

export type ColumnSpan = {
	path: string;
	start: number;
	end: number;
};

type SpanList = {
	spans: ColumnSpan[];
	end: number;
};

const columnNameRegex = /\s*(`(?:[^`\\]|\\.|``)*`)/y;
const fieldNameRegex = /\s*(`(?:[^`\\]|\\.|``)*`|[^\s`(),]+)/y;
const nestedOpeningRegex = /\bNested\s*$/;
const bodyKeywordRegex = /\b(?:AS|ENGINE)\b/i;

export function findColumnSpans(sql: string): ColumnSpan[] {
	const masked: string = blankQuoted(sql);
	const opening: number = masked.indexOf('(');

	return opening === -1 || bodyKeywordRegex.test(masked.slice(0, opening))
		? []
		: listSpans(sql, masked, opening + 1, null).spans;
}

function listSpans(sql: string, masked: string, listStart: number, parent: string | null): SpanList {
	const spans: ColumnSpan[] = [];
	let depth: number = 0;
	let start: number = listStart;
	let path: string | null = readPath(sql, start, parent);
	let inner: ColumnSpan[] = [];

	const close = (end: number): void => {
		if (path !== null) {
			spans.push({ path, start, end }, ...inner);
		}
	};

	for (let index = listStart; index < masked.length; index++) {
		const character: string = masked[index];

		if (character === '(') {
			if (path !== null && nestedOpeningRegex.test(masked.slice(start, index))) {
				const nested: SpanList = listSpans(sql, masked, index + 1, path);

				inner.push(...nested.spans);
				index = nested.end;
			} else {
				depth++;
			}
		} else if (character === ')' && depth > 0) {
			depth--;
		} else if (character === ')') {
			close(index);

			return { spans, end: index };
		} else if (character === ',' && depth === 0) {
			close(index);
			start = index + 1;
			path = readPath(sql, start, parent);
			inner = [];
		}
	}

	close(masked.length);

	return { spans, end: masked.length };
}

function readPath(sql: string, start: number, parent: string | null): string | null {
	const nameRegex: RegExp = parent === null ? columnNameRegex : fieldNameRegex;
	nameRegex.lastIndex = start;

	const token: string | undefined = nameRegex.exec(sql)?.[1];

	if (token === undefined) {
		return null;
	}

	const name: string = token.startsWith('`') ? unquote(token) : token;

	return parent === null ? name : `${parent}.${name}`;
}
