import type { SourceRange } from './parser';

export type Edit = SourceRange & {
	text: string;
};

export function applyEdits(
	sql: string,
	edits: readonly Edit[],
	{ start, end }: SourceRange = { start: 0, end: sql.length },
): string {
	return edits
		.filter((edit) => edit.start >= start && edit.end <= end)
		.sort((left, right) => right.start - left.start)
		.reduce(
			(text: string, edit) => text.slice(0, edit.start - start) + edit.text + text.slice(edit.end - start),
			sql.slice(start, end),
		);
}
