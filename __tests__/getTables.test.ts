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

		expect(await load([{ name: 'v', createCommand, asSelect }])).toEqual([{ name: 'v', createCommand, asSelect }]);
	});

	test('an object without a query has none instead of an empty one', async () => {
		const [table] = await load([{ createCommand: 'CREATE TABLE shop.t (id UInt64) ENGINE = Memory', asSelect: '' }]);

		expect(table.asSelect).toBeNull();
	});

	test('sandbox objects are left out of tables and columns', async () => {
		await load([]);
		await getColumns({} as ClickHouseClient, ['shop']);

		jest.mocked(executeQuery).mock.calls.forEach(([, query, params]) => {
			expect(query).toContain('not startsWith(');
			expect(params).toMatchObject({ sandboxPrefix: 'chflow_sandbox_' });
		});
	});
});
