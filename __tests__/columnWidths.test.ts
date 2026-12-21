import { maxDetailWidth, widenColumns, type DetailWidth } from '@/app/sandbox/columnWidths';

const widen = (detail: DetailWidth, fixed: number[] = []): number[] =>
	widenColumns([100, 200, 100], new Map([[1, detail]]), new Set(fixed));

test.each<[string, DetailWidth, number[], number[]]>([
	['grows to fit its details', { span: 1, width: 350 }, [], [100, 350, 100]],
	['does not shrink to its details', { span: 1, width: 50 }, [], [100, 200, 100]],
	['stops at the limit', { span: 1, width: 5000 }, [], [100, maxDetailWidth, 100]],
	['keeps the width chosen by the user', { span: 1, width: 350 }, [1], [100, 200, 100]],
	['shares the growth with the other columns of its details', { span: 2, width: 400 }, [], [100, 250, 150]],
	['leaves the growth to the columns that the user did not resize', { span: 2, width: 400 }, [1], [100, 200, 200]],
])('a column %s', (_, detail, fixed, expected) => {
	expect(widen(detail, fixed)).toEqual(expected);
});
