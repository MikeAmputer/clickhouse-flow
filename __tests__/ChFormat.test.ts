import { format } from 'sql-formatter';
import { formatSql } from '../app/schema/ChFormat';

jest.mock('sql-formatter', () => ({ format: jest.fn(jest.requireActual('sql-formatter').format) }));

describe('formatSql', () => {
	beforeEach(() => {
		jest.mocked(format).mockClear();
	});

	test('formats a statement', () => {
		expect(formatSql('SELECT id FROM shop.t')).toBe('SELECT\n  id\nFROM\n  shop.t');
	});

	test('keeps an empty statement empty', () => {
		expect(formatSql('')).toBe('');
	});

	test('keeps a statement as it is when it cannot be formatted, and tries only once', () => {
		const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
		const sql = 'CREATE TABLE shop.t (`id` UInt64, `user\\`s` UInt8) ENGINE = MergeTree ORDER BY id';

		expect([formatSql(sql), formatSql(sql)]).toEqual([sql, sql]);
		expect(warn).toHaveBeenCalledTimes(1);

		warn.mockRestore();
	});

	test('formats the same statement once', () => {
		const sql = 'SELECT name FROM shop.users';

		expect(formatSql(sql)).toBe(formatSql(sql));
		expect(format).toHaveBeenCalledTimes(1);
	});

	test('forgets the statements that were not used for the longest time', () => {
		jest.mocked(format).mockImplementation((sql) => sql);

		formatSql('used often');
		formatSql('used once');

		for (let i = 0; i < 4_999; i++) {
			formatSql(`statement ${i}`);
			formatSql('used often');
		}

		jest.mocked(format).mockClear();
		formatSql('used often');
		expect(format).not.toHaveBeenCalled();

		formatSql('used once');
		expect(format).toHaveBeenCalledTimes(1);
	});
});
