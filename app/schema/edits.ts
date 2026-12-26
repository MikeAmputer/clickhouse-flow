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

export function findFirstFrom(sorted: readonly SourceRange[], start: number): number {
	let low: number = 0;
	let high: number = sorted.length;

	while (low < high) {
		const middle: number = Math.floor((low + high) / 2);

		if (sorted[middle].start < start) {
			low = middle + 1;
		} else {
			high = middle;
		}
	}

	return low;
}
