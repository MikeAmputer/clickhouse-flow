/**
 * Small helpers for nodes of the syntax tree: get the text or the name of a node, create a node.
 */
import type { Expression, FunctionCall, Identifier, Name, Select, SourceRange, StringLiteral } from './ast';

export function textOf(sql: string, { start, end }: SourceRange): string {
	return sql.slice(start, end);
}

export function readName(node: StringLiteral | Identifier): string {
	return node.kind === 'string' ? node.value : joinNames(node.parts).text;
}

export function joinNames(parts: readonly Name[]): Name {
	return {
		text: parts.map(({ text }) => text).join('.'),
		isQuoted: parts.some(({ isQuoted }) => isQuoted),
		start: parts[0].start,
		end: parts[parts.length - 1].end,
	};
}

export function createCall(
	name: string,
	nameRange: SourceRange,
	args: Expression[] | null,
	range: SourceRange,
	isOperator: boolean,
): FunctionCall {
	return {
		kind: 'function',
		name,
		nameParts: [],
		nameRange,
		isOperator,
		isDistinct: false,
		parameters: null,
		arguments: args,
		filter: null,
		window: null,
		...range,
	};
}

export function createSelect(): Select {
	return {
		kind: 'select',
		isRecursive: false,
		with: [],
		tables: [],
		clauses: [],
		windows: [],
		interpolatedNames: [],
		start: 0,
		end: 0,
	};
}
