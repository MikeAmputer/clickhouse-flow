import { textOf, type SourceRange } from './parser';

export type Edit = SourceRange & {
	text: string;
};

export function replaceRange({ start, end }: SourceRange, text: string): Edit {
	return { start, end, text };
}

export function applyEdits(
	sql: string,
	edits: readonly Edit[],
	range: SourceRange = { start: 0, end: sql.length },
): string {
	const { start, end }: SourceRange = range;

	return edits
		.filter((edit) => edit.start >= start && edit.end <= end)
		.sort((left, right) => right.start - left.start)
		.reduce(
			(text: string, edit) => text.slice(0, edit.start - start) + edit.text + text.slice(edit.end - start),
			textOf(sql, range),
		);
}
