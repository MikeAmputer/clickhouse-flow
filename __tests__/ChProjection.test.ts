import { readDefinition, type ChProjection } from '../app/schema/ChDefinition';

const extractProjections = (createCommand: string): ChProjection[] =>
	readDefinition({ database: 'db', engineFull: '', createCommand }).projections;

describe('projections of a definition', () => {
	it('returns the name and query of every projection', () => {
		const sql: string =
			'CREATE TABLE db.t (`id` UInt64, `ts` DateTime, ' +
			'PROJECTION by_ts (SELECT * ORDER BY ts), ' +
			'PROJECTION `daily totals` (SELECT toDate(ts), count() GROUP BY toDate(ts)), ' +
			'INDEX i id TYPE minmax GRANULARITY 1) ENGINE = MergeTree ORDER BY (id, ts)';

		expect(extractProjections(sql)).toEqual([
			{ name: 'by_ts', query: 'SELECT * ORDER BY ts', options: '' },
			{ name: 'daily totals', query: 'SELECT toDate(ts), count() GROUP BY toDate(ts)', options: '' },
		]);
	});

	it('keeps what follows the query and reads a projection without parentheses', () => {
		const sql: string =
			'CREATE TABLE db.t (`id` UInt64, ' +
			'PROJECTION a (SELECT id ORDER BY id) WITH SETTINGS (index_granularity = 64), ' +
			'PROJECTION b INDEX id TYPE basic) ENGINE = MergeTree ORDER BY id';

		expect(extractProjections(sql)).toEqual([
			{ name: 'a', query: 'SELECT id ORDER BY id', options: 'WITH SETTINGS (index_granularity = 64)' },
			{ name: 'b', query: 'INDEX id TYPE basic', options: '' },
		]);
	});

	it('ignores columns and strings that only look like projections', () => {
		const sql: string =
			"CREATE TABLE db.t (`PROJECTION` String DEFAULT 'PROJECTION p (SELECT 1)') ENGINE = MergeTree ORDER BY tuple()";

		expect(extractProjections(sql)).toEqual([]);
		expect(extractProjections('CREATE DICTIONARY db.d')).toEqual([]);
	});
});
