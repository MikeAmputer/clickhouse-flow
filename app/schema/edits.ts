import type { SourceRange } from './parser';

export type Edit = SourceRange & {
	text: string;
};

export function applyEdits(sql: string, edits: readonly Edit[]): string {
	return [...edits]
		.sort((left, right) => right.start - left.start)
		.reduce((text: string, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end), sql);
}
