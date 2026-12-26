/**
 * Units of time and their other names, after src/Parsers/parseIntervalKind.cpp of ClickHouse
 * (Copyright 2016-2026 ClickHouse, Inc., Apache License 2.0). DAY is also DAYS, SQL_TSI_DAY, DD or D.
 */

const abbreviations = {
	NANOSECOND: ['NS'],
	MICROSECOND: [],
	MILLISECOND: ['MS'],
	SECOND: ['SS', 'S'],
	MINUTE: ['MI', 'N'],
	HOUR: ['HH', 'H'],
	DAY: ['DD', 'D'],
	WEEK: ['WK', 'WW'],
	MONTH: ['MM', 'M'],
	QUARTER: ['QQ', 'Q'],
	YEAR: ['YYYY', 'YY'],
} as const satisfies Readonly<Record<string, readonly string[]>>;

export type IntervalUnit = keyof typeof abbreviations;

export const intervalUnits = Object.keys(abbreviations) as IntervalUnit[];

const unitsByKeyword: ReadonlyMap<string, IntervalUnit> = new Map(
	intervalUnits.flatMap((unit) =>
		[unit, `${unit}S`, `SQL_TSI_${unit}`, ...abbreviations[unit]].map((keyword): [string, IntervalUnit] => [
			keyword,
			unit,
		]),
	),
);

export function findIntervalUnit(keyword: string): IntervalUnit | null {
	return unitsByKeyword.get(keyword) ?? null;
}
