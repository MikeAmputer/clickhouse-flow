/**
 * Estimates the size of a query node before it is drawn, to find a free spot for it.
 * The numbers follow the styles of `SqlTableInfo` and the header of `SideNodeFrame`.
 */
import type { BoxSize } from './freeSpot';

export const queryNodeMaxWidth = 800;

const minWidth = 250;
const characterWidth = 7.94;
const lineHeight = 16.9;
const horizontalPadding = 40;
const verticalPadding = 14;
const headerHeight = 33;

export function estimateQuerySize(sql: string): BoxSize {
	const lengths: number[] = sql.split('\n').map((line) => line.length);
	const longest: number = lengths.reduce((longest, length) => Math.max(longest, length), 0);
	const maxCharacters: number = Math.floor((queryNodeMaxWidth - horizontalPadding) / characterWidth);
	const lineCount: number = lengths.reduce(
		(count, length) => count + Math.max(1, Math.ceil(length / maxCharacters)),
		0,
	);

	return {
		width: Math.min(queryNodeMaxWidth, Math.max(minWidth, Math.ceil(longest * characterWidth) + horizontalPadding)),
		height: Math.ceil(lineCount * lineHeight) + verticalPadding + headerHeight,
	};
}
