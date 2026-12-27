jest.mock('../app/db', () => ({ executeQuery: jest.fn() }));

import type { ClickHouseClient } from '@clickhouse/client';
import { executeQuery } from '../app/db';
import { getColumns } from '../app/db/columns';
import { getTables, type ChTable } from '../app/db/tables';

describe('getTables', () => {
	beforeEach(() => jest.clearAllMocks());

	const load = (tables: Partial<ChTable>[]): Promise<ChTable[]> => {
		jest.mocked(executeQuery).mockResolvedValue(tables);

		return getTables({} as ClickHouseClient, ['shop']);
	};

	test('returns statements as ClickHouse stores them', async () => {
		const createCommand = 'CREATE VIEW shop.v AS SELECT id FROM shop.t';
		const asSelect = 'SELECT id FROM shop.t';

		const view = { name: 'v', engineFull: '', createCommand, asSelect };

		expect(await load([view])).toEqual([view]);
	});

	test('an object without a query has none instead of an empty one', async () => {
		const createCommand = 'CREATE TABLE shop.t (id UInt64) ENGINE = Memory';
		const [table] = await load([{ engineFull: 'Memory', createCommand, asSelect: '' }]);

		expect(table.asSelect).toBeNull();
	});

	test.each([
		['`Null`', 'Null'],
		['MergeTree ORDER BY `order id`', 'MergeTree ORDER BY `order id`'],
	])('the engine %s is returned as %s, without quotes around its name', async (engineFull, expected) => {
		const [table] = await load([{ engineFull }]);

		expect(table.engineFull).toBe(expected);
	});

	test('sandbox objects are left out of tables and columns', async () => {
		await load([]);
		await getColumns({} as ClickHouseClient, ['shop']);

		jest.mocked(executeQuery).mock.calls.forEach(([, query, params]) => {
			expect(query).toContain('not startsWith(');
			expect(query).toContain("'.inner'");
			expect(params).toMatchObject({ sandboxPrefix: 'chflow_sandbox_' });
		});
	});
});
