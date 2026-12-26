import type { Identifier, Name, SourceRange, StringLiteral } from './ast';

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
