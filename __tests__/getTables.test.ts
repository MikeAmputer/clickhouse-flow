jest.mock('../app/db', () => ({ executeQuery: jest.fn() }));

import type { ClickHouseClient } from '@clickhouse/client';
import { executeQuery } from '../app/db';
import { getTables, type ChTable } from '../app/db/tables';

describe('getTables', () => {
	const load = (tables: Partial<ChTable>[]): Promise<ChTable[]> => {
		jest.mocked(executeQuery).mockResolvedValue(tables);

		return getTables({} as ClickHouseClient, ['shop']);
	};

	test('formats create commands and queries', async () => {
		const [table] = await load([
			{ createCommand: 'CREATE VIEW shop.v AS SELECT id FROM shop.t', asSelect: 'SELECT id FROM shop.t' },
		]);

		expect(table.createCommand).toContain('\n');
		expect(table.asSelect).toBe('SELECT\n  id\nFROM\n  shop.t');
	});

	test('keeps a statement as it is when it cannot be formatted', async () => {
		const createCommand = 'CREATE TABLE shop.t (`id` UInt64, `user\\`s` UInt8) ENGINE = MergeTree ORDER BY id';
		const [table] = await load([{ createCommand, asSelect: null }]);

		expect(table.createCommand).toBe(createCommand);
		expect(table.asSelect).toBeNull();
	});

	test('keeps a query as it is when it cannot be formatted', async () => {
		const asSelect = 'SELECT `user\\`s` FROM shop.t';
		const [table] = await load([{ createCommand: 'CREATE VIEW shop.v AS SELECT 1', asSelect }]);

		expect(table.asSelect).toBe(asSelect);
	});

	test('one statement that cannot be formatted does not affect the other tables', async () => {
		const tables = await load([
			{ name: 'healthy', createCommand: 'CREATE TABLE shop.healthy (id UInt64) ENGINE = Memory', asSelect: null },
			{ name: 'odd', createCommand: 'CREATE TABLE shop.odd (`user\\`s` UInt8) ENGINE = Memory', asSelect: null },
		]);

		expect(tables.map((table) => table.name)).toEqual(['healthy', 'odd']);
	});
});
