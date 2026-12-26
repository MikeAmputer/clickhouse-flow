import type { Interval, RefreshDefinition } from './parser';

export const intervalUnits = [
	'NANOSECOND',
	'MICROSECOND',
	'MILLISECOND',
	'SECOND',
	'MINUTE',
	'HOUR',
	'DAY',
	'WEEK',
	'MONTH',
	'QUARTER',
	'YEAR',
] as const;

export type IntervalUnit = (typeof intervalUnits)[number];

export type IntervalPart = { value: number; unit: IntervalUnit };

export type RefreshInterval = IntervalPart[];

export type RefreshMode = 'replace' | 'append' | 'append incremental';

export type RefreshStrategy = {
	schedule: { kind: 'every' | 'after'; interval: RefreshInterval } | null;
	offset: RefreshInterval | null;
	randomizeFor: RefreshInterval | null;
	dependsOn: string[];
	mode: RefreshMode;
};

const unitPrefixRegex = /^SQL_TSI_/;

export function readRefreshStrategy(refresh: RefreshDefinition, defaultDatabase: string): RefreshStrategy {
	const { schedule, offset, randomize, dependencies, append }: RefreshDefinition = refresh;
	const interval: RefreshInterval | null = readInterval(refresh.period);

	return {
		schedule: schedule && interval ? { kind: schedule === 'EVERY' ? 'every' : 'after', interval } : null,
		offset: readInterval(offset),
		randomizeFor: readInterval(randomize),
		dependsOn: dependencies.map(({ database, table }) => `${database?.text ?? defaultDatabase}.${table.text}`),
		mode: append ?? 'replace',
	};
}

export function formatInterval(interval: RefreshInterval): string {
	return interval.map((p) => `${p.value} ${p.unit}${p.value === 1 ? '' : 'S'}`).join(' ');
}

export function formatRefreshStrategy(strategy: RefreshStrategy): string {
	const schedule: string[] = [];

	if (strategy.schedule) {
		schedule.push(strategy.schedule.kind === 'every' ? 'EVERY' : 'AFTER', formatInterval(strategy.schedule.interval));
	}
	if (strategy.offset) schedule.push('OFFSET', formatInterval(strategy.offset));
	if (strategy.randomizeFor) schedule.push('RANDOMIZE FOR', formatInterval(strategy.randomizeFor));

	const lines: string[] = [];

	if (schedule.length > 0) lines.push(schedule.join(' '));
	if (strategy.dependsOn.length > 0) lines.push(`DEPENDS ON ${strategy.dependsOn.join(', ')}`);
	if (strategy.mode !== 'replace') lines.push(strategy.mode.toUpperCase());

	const [first = '', ...rest] = lines;

	return [`REFRESH ${first}`.trim(), ...rest].join('\n');
}

function readInterval(interval: Interval[]): RefreshInterval | null {
	const parts: RefreshInterval = interval.map(({ amount, unit }) => ({
		value: Number(amount),
		unit: unit.replace(unitPrefixRegex, '').replace(/S$/, '') as IntervalUnit,
	}));

	return parts.length > 0 ? parts : null;
}
