import { readDefinition } from '../app/schema/ChDefinition';
import { formatRefreshStrategy, type RefreshStrategy } from '../app/schema/ChRefresh';
import { intervalUnits } from '../app/schema/parser';

const parse = (sql: string): RefreshStrategy | null => {
	const createCommand: string = sql.startsWith('CREATE') ? sql : `CREATE MATERIALIZED VIEW db.mv ${sql}`;

	return readDefinition({ database: 'db', createCommand }).refresh;
};

describe('refresh strategy of a definition', () => {
	test('returns null when there is no REFRESH clause', () => {
		expect(parse('CREATE MATERIALIZED VIEW test_mv TO example AS SELECT 1')).toBeNull();
	});

	test('ignores REFRESH inside the SELECT body', () => {
		expect(parse('CREATE MATERIALIZED VIEW mv TO t AS SELECT 1 AS refresh_every')).toBeNull();
		expect(parse("CREATE MATERIALIZED VIEW mv TO t AS SELECT 'REFRESH EVERY 1 HOUR'")).toBeNull();
	});

	test('REFRESH EVERY', () => {
		expect(parse('CREATE MATERIALIZED VIEW mv REFRESH EVERY 1 MINUTE TO example AS SELECT 1')).toEqual({
			schedule: { kind: 'every', interval: [{ value: 1, unit: 'MINUTE' }] },
			offset: null,
			randomizeFor: null,
			dependsOn: [],
			mode: 'replace',
		});
	});

	test('REFRESH AFTER', () => {
		expect(parse('CREATE MATERIALIZED VIEW mv REFRESH AFTER 30 SECONDS TO example AS SELECT 1')?.schedule).toEqual({
			kind: 'after',
			interval: [{ value: 30, unit: 'SECOND' }],
		});
	});

	test('compound intervals', () => {
		expect(parse('REFRESH EVERY 1 MINUTE 30 SECONDS')?.schedule?.interval).toEqual([
			{ value: 1, unit: 'MINUTE' },
			{ value: 30, unit: 'SECOND' },
		]);
	});

	test.each([
		['5 S', 'SECOND'],
		['5 MS', 'MILLISECOND'],
		['5 MI', 'MINUTE'],
		['5 M', 'MONTH'],
		['5 SQL_TSI_DAY', 'DAY'],
	])('reads the abbreviated interval %s', (interval, unit) => {
		expect(parse(`REFRESH EVERY ${interval}`)?.schedule?.interval).toEqual([{ value: 5, unit }]);
	});

	test.each(intervalUnits)('accepts %s in singular and plural form', (unit) => {
		expect(parse(`REFRESH EVERY 1 ${unit}`)?.schedule?.interval).toEqual([{ value: 1, unit }]);
		expect(parse(`REFRESH EVERY 2 ${unit}S`)?.schedule?.interval).toEqual([{ value: 2, unit }]);
		expect(parse(`REFRESH EVERY 2 ${unit.toLowerCase()}s`)?.schedule?.interval).toEqual([{ value: 2, unit }]);
	});

	test('singular and plural are interchangeable regardless of the value', () => {
		expect(parse('REFRESH EVERY 1 HOURS')?.schedule?.interval).toEqual([{ value: 1, unit: 'HOUR' }]);
		expect(parse('REFRESH EVERY 5 HOUR')?.schedule?.interval).toEqual([{ value: 5, unit: 'HOUR' }]);
	});

	test('is case-insensitive and whitespace/newline tolerant', () => {
		const sql = 'CREATE MATERIALIZED VIEW mv\n  refresh\n\tevery  2   hours  5 minutes\nTO example\nAS\nSELECT 1';
		expect(parse(sql)?.schedule?.interval).toEqual([
			{ value: 2, unit: 'HOUR' },
			{ value: 5, unit: 'MINUTE' },
		]);
	});

	test('OFFSET and RANDOMIZE FOR', () => {
		const result = parse(
			'CREATE MATERIALIZED VIEW mv REFRESH EVERY 1 DAY OFFSET 2 HOUR 30 MINUTE RANDOMIZE FOR 10 MINUTE TO t AS SELECT 1',
		);
		expect(result?.offset).toEqual([
			{ value: 2, unit: 'HOUR' },
			{ value: 30, unit: 'MINUTE' },
		]);
		expect(result?.randomizeFor).toEqual([{ value: 10, unit: 'MINUTE' }]);
	});

	test('DEPENDS ON with qualified, unqualified and quoted names', () => {
		const result = parse(
			'CREATE MATERIALIZED VIEW mv REFRESH EVERY 1 HOUR DEPENDS ON other.a, b, `my db`.`c-d` TO t AS SELECT 1',
		);
		expect(result?.dependsOn).toEqual(['other.a', 'db.b', 'my db.c-d']);
	});

	test('DEPENDS ON without a schedule', () => {
		const result = parse('CREATE MATERIALIZED VIEW mv REFRESH DEPENDS ON other.a TO t AS SELECT 1');
		expect(result?.schedule).toBeNull();
		expect(result?.dependsOn).toEqual(['other.a']);
	});

	test('APPEND TO', () => {
		expect(parse('CREATE MATERIALIZED VIEW mv REFRESH EVERY 1 HOUR APPEND TO db.t AS SELECT 1')?.mode).toBe('append');
	});

	test('APPEND INCREMENTAL TO', () => {
		const sql = 'CREATE MATERIALIZED VIEW mv REFRESH EVERY 1 HOUR APPEND INCREMENTAL TO db.t AS SELECT 1';
		expect(parse(sql)?.mode).toBe('append incremental');
	});

	test('no APPEND means replace', () => {
		expect(parse('CREATE MATERIALIZED VIEW mv REFRESH EVERY 1 HOUR TO db.t AS SELECT 1')?.mode).toBe('replace');
	});

	test('SETTINGS are skipped and do not hide APPEND', () => {
		const result = parse(
			"CREATE MATERIALIZED VIEW mv REFRESH EVERY 1 HOUR SETTINGS refresh_retries = 3, x = 'a b' APPEND TO t AS SELECT 1",
		);
		expect(result?.mode).toBe('append');
		expect(result?.schedule?.kind).toBe('every');
	});

	test('all options together', () => {
		const result = parse(
			'CREATE MATERIALIZED VIEW mv ON CLUSTER c REFRESH EVERY 1 DAY OFFSET 1 HOUR RANDOMIZE FOR 5 MINUTES ' +
				'DEPENDS ON x.y SETTINGS refresh_retries = 0 APPEND TO t (a UInt8) AS SELECT 1',
		);
		expect(result).toEqual({
			schedule: { kind: 'every', interval: [{ value: 1, unit: 'DAY' }] },
			offset: [{ value: 1, unit: 'HOUR' }],
			randomizeFor: [{ value: 5, unit: 'MINUTE' }],
			dependsOn: ['x.y'],
			mode: 'append',
		});
	});

	test('does not mistake a column named refresh for a clause', () => {
		expect(parse('CREATE MATERIALIZED VIEW mv (refresh UInt8) ENGINE = Memory AS SELECT 1')).toBeNull();
	});

	test('invalid or unsupported interval leaves schedule null', () => {
		expect(parse('REFRESH EVERY foo MINUTE')?.schedule).toBeNull();
		expect(parse('REFRESH EVERY 1 CENTURY')?.schedule).toBeNull();
		expect(parse('REFRESH EVERY 1')?.schedule).toBeNull();
	});

	test('stops at the first unsupported unit in a compound interval', () => {
		expect(parse('REFRESH EVERY 1 MINUTE 5 FOOBARS')?.schedule?.interval).toEqual([{ value: 1, unit: 'MINUTE' }]);
	});
});

describe('formatRefreshStrategy', () => {
	test('formats every option', () => {
		const strategy = parse(
			'CREATE MATERIALIZED VIEW mv REFRESH EVERY 1 minute 30 seconds OFFSET 1 hour RANDOMIZE FOR 5 minutes ' +
				'DEPENDS ON a.b, c APPEND TO t AS SELECT 1',
		)!;
		expect(formatRefreshStrategy(strategy)).toBe(
			'REFRESH EVERY 1 MINUTE 30 SECONDS OFFSET 1 HOUR RANDOMIZE FOR 5 MINUTES\nDEPENDS ON a.b, db.c\nAPPEND',
		);
	});

	test('formats append incremental', () => {
		const strategy = parse('REFRESH EVERY 1 HOUR APPEND INCREMENTAL TO t')!;
		expect(formatRefreshStrategy(strategy)).toBe('REFRESH EVERY 1 HOUR\nAPPEND INCREMENTAL');
	});

	test('omits the depends-on line when there are no dependencies', () => {
		const strategy = parse('REFRESH EVERY 1 HOUR APPEND TO t')!;
		expect(formatRefreshStrategy(strategy)).toBe('REFRESH EVERY 1 HOUR\nAPPEND');
	});

	test('omits the mode line for replace', () => {
		const strategy = parse('REFRESH EVERY 1 HOUR DEPENDS ON a.b TO t')!;
		expect(formatRefreshStrategy(strategy)).toBe('REFRESH EVERY 1 HOUR\nDEPENDS ON a.b');
	});

	test('keeps REFRESH and DEPENDS ON on one line when there is no schedule', () => {
		const strategy = parse('CREATE MATERIALIZED VIEW mv REFRESH DEPENDS ON a.b, c TO t AS SELECT 1')!;
		expect(formatRefreshStrategy(strategy)).toBe('REFRESH DEPENDS ON a.b, db.c');
	});

	test('puts the mode on its own line after REFRESH DEPENDS ON when there is no schedule', () => {
		const strategy = parse('CREATE MATERIALIZED VIEW mv REFRESH DEPENDS ON a.b APPEND TO t AS SELECT 1')!;
		expect(formatRefreshStrategy(strategy)).toBe('REFRESH DEPENDS ON a.b\nAPPEND');
	});

	test('formats a simple schedule', () => {
		expect(formatRefreshStrategy(parse('REFRESH AFTER 2 hours')!)).toBe('REFRESH AFTER 2 HOURS');
	});
});
