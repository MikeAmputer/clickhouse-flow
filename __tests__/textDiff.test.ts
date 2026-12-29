import { diffLines, type DiffLine, type DiffRow } from '../app/canvas/textDiff';

const describeLine = (line: DiffLine | null): string =>
	line?.segments.map((segment) => (segment.changed ? `[${segment.text}]` : segment.text)).join('') ?? '';

const summaryOf = (rows: DiffRow[]): string[] =>
	rows.map((row) => `${row.status}: ${describeLine(row.base)} | ${describeLine(row.target)}`);

const diff = (base: string[], target: string[]): string[] => summaryOf(diffLines(base.join('\n'), target.join('\n')));

describe('diffLines', () => {
	test('identical texts are all the same', () => {
		expect(diff(['SELECT', '  id'], ['SELECT', '  id'])).toEqual(['same: SELECT | SELECT', 'same:   id |   id']);
	});

	test('a changed value is marked inside its line', () => {
		expect(diff(['TTL ts + INTERVAL 90 DAY'], ['TTL ts + INTERVAL 7 DAY'])).toEqual([
			'changed: TTL ts + INTERVAL [90] DAY | TTL ts + INTERVAL [7] DAY',
		]);
	});

	test('an inserted line stands on its own', () => {
		expect(diff(['a', 'c'], ['a', 'b', 'c'])).toEqual(['same: a | a', 'added:  | b', 'same: c | c']);
	});

	test('a deleted line stands on its own', () => {
		expect(diff(['a', 'b', 'c'], ['a', 'c'])).toEqual(['same: a | a', 'removed: b | ', 'same: c | c']);
	});

	test('a removed column and an added one are not shown as one changed line', () => {
		expect(diff(['  legacy_flag UInt8,'], ['  source String,'])).toEqual([
			'removed:   legacy_flag UInt8, | ',
			'added:  |   source String,',
		]);
	});

	test('a retyped column is paired with itself when a neighbor was replaced', () => {
		expect(
			diff(
				['  event_time Date,', '  legacy_flag UInt8,', '  url String'],
				['  event_time DateTime,', '  source String,', '  url String'],
			),
		).toEqual([
			'changed:   event_time [Date], |   event_time [DateTime],',
			'removed:   legacy_flag UInt8, | ',
			'added:  |   source String,',
			'same:   url String |   url String',
		]);
	});

	test('similar lines with a different first word are paired', () => {
		expect(diff(['  event_time AS event_date,'], ['  toDate(event_time) AS event_date,'])).toEqual([
			'changed:   event_time AS event_date, |   [toDate(]event_time[)] AS event_date,',
		]);
	});

	test('a comma gained by the previously last line is not a change', () => {
		expect(diff(['  url String'], ['  url String,', '  source String'])).toEqual([
			'same:   url String |   url String,',
			'added:  |   source String',
		]);
	});

	test('indentation and identifier quoting are not changes', () => {
		expect(diff(['  `id` UInt64'], ['    id UInt64'])).toEqual(['same:   `id` UInt64 |     id UInt64']);
	});

	test('each side keeps its own line numbers', () => {
		const rows = diffLines('a\nc', 'a\nb\nc');

		expect(rows.map((row) => [row.base?.number ?? null, row.target?.number ?? null])).toEqual([
			[1, 1],
			[null, 2],
			[2, 3],
		]);
	});

	test('a missing base makes every line added', () => {
		expect(summaryOf(diffLines(null, 'a\nb'))).toEqual(['added:  | a', 'added:  | b']);
	});

	test('a missing target makes every line removed', () => {
		expect(summaryOf(diffLines('a\nb', null))).toEqual(['removed: a | ', 'removed: b | ']);
	});
});
