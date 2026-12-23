export type DetailWidth = {
	span: number;
	width: number;
};

export const maxDetailWidth: number = 600;

export function widenColumns(
	widths: readonly number[],
	details: ReadonlyMap<number, DetailWidth>,
	fixed: ReadonlySet<number>,
): number[] {
	const widened: number[] = [...widths];

	details.forEach(({ span, width }, start) => {
		const positions: number[] = Array.from({ length: span }, (_, offset) => start + offset);
		const flexible: number[] = positions.filter((position) => !fixed.has(position));
		const missing: number =
			Math.min(width, maxDetailWidth) - positions.reduce((sum, position) => sum + widths[position], 0);

		if (missing > 0) {
			flexible.forEach((position) => {
				widened[position] += Math.ceil(missing / flexible.length);
			});
		}
	});

	return widened;
}
