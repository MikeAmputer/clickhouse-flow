import { readDefinition } from '../app/schema/definition';
import { warnAboutPartlyRead } from '../app/schema/partlyRead';

const hour = 60 * 60 * 1000;

const warn = (createCommand: string, connection: string = 'production'): void =>
	warnAboutPartlyRead(connection, [
		{ fullName: 'shop.v', definition: readDefinition({ database: 'shop', createCommand }) },
	]);

const odd = 'CREATE VIEW shop.v FANCY CLAUSE AS SELECT id FROM shop.orders';

describe('warnAboutPartlyRead', () => {
	let start = 0;
	let log: jest.SpyInstance;

	const messages = (): string[] => log.mock.calls.map(([message]) => message);

	beforeEach(() => {
		start += 10 * hour;
		jest.spyOn(Date, 'now').mockReturnValue(start);
		log = jest.spyOn(console, 'warn').mockImplementation(() => {});
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	test('names the object, the connection and the part that could not be read', () => {
		warn(odd);

		expect(messages()).toEqual([
			'Could not read a part of "shop.v" in "production", its links and comparison may be incomplete: FANCY CLAUSE',
		]);
	});

	test('repeats the same warning only after an hour', () => {
		warn(odd);
		jest.mocked(Date.now).mockReturnValue(start + hour - 1);
		warn(odd);
		expect(messages()).toHaveLength(1);

		jest.mocked(Date.now).mockReturnValue(start + hour);
		warn(odd);
		warn(odd);
		expect(messages()).toHaveLength(2);
	});

	test('writes another part or another connection at once', () => {
		warn(odd);
		warn(odd.replace('FANCY', 'OTHER'));
		warn(odd, 'staging');

		expect(messages()).toHaveLength(3);
	});

	test('writes nothing for a definition that was read in full or is empty', () => {
		warn('CREATE VIEW shop.v AS SELECT id FROM shop.orders');
		warn('');

		expect(messages()).toEqual([]);
	});

	test.each([
		['separate parts', 'CREATE VIEW shop.v ODD AS SELECT 1 FANCY\n  CLAUSE', ': ODD, ? FANCY CLAUSE'],
		[
			'the query of a dictionary',
			"CREATE DICTIONARY shop.v (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT 1 FANCY CLAUSE'))",
			': ? FANCY CLAUSE',
		],
	])('describes %s', (_, createCommand, expected) => {
		warn(createCommand);

		expect(messages()).toEqual([expect.stringContaining(expected)]);
	});

	test.each([
		['the text of a plain string', "TOKEN 'secret'", 'TOKEN ?'],
		['the text of several strings', "TOKEN 'secret', 'secret'", 'TOKEN ? , ?'],
		['the text after an escaped quote', "TOKEN 'a\\'secret'", 'TOKEN ?'],
		['the text after a doubled quote', "TOKEN 'a''secret'", 'TOKEN ?'],
		['the text after a backslash before the closing quote', "TOKEN 'a\\\\' NEXT 'secret'", 'TOKEN ? NEXT ?'],
		['the text after a line break', "TOKEN 'a\nsecret'", 'TOKEN ?'],
		['the text in curly quotes', 'TOKEN \u2018secret\u2019', 'TOKEN ?'],
		['the text of a heredoc', "TOKEN $$it's secret$$", 'TOKEN ?'],
		['the text of a heredoc with a tag', 'TOKEN $tag$ secret $tag$', 'TOKEN ?'],
		['the text of a hexadecimal string', "TOKEN x'736563726574'", 'TOKEN ?'],
		['the text of a string without an end', "TOKEN 'secret words", 'TOKEN ?'],
		['the text of a comment', 'TOKEN /* secret */ NEXT', 'TOKEN, NEXT'],
		['whole numbers', 'TOKEN 12345, -7', 'TOKEN ? , - ?'],
		['other numbers', 'TOKEN 1.5 1e10 0xFF 1_000', 'TOKEN ? ? ? ?'],
		['numbers but not digits in names', 'TOKEN orders_2024 `7days` 42', 'TOKEN orders_2024 `7days` ?'],
	])('hides %s', (_, part, expected) => {
		warn(`CREATE VIEW shop.v ${part}`);

		expect(messages()).toHaveLength(1);
		expect(messages()[0].split(': ')[1]).toBe(expected);
	});

	test.each([
		['an expression', "CREATE VIEW shop.v AS SELECT 1 WHERE token ~~~ 'secret'", 'token ~ ~ ~ ?'],
		[
			'the query of a dictionary',
			"CREATE DICTIONARY shop.v (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT 1 WHERE token ~~~ \\'secret\\''))",
			'token ~ ~ ~ ?',
		],
		[
			'the condition of a dictionary',
			"CREATE DICTIONARY shop.v (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 't' WHERE 'token ~~~ \\'secret\\''))",
			'token ~ ~ ~ ?',
		],
		['a statement that could not be read at all', "UNKNOWN STATEMENT 'secret'", 'UNKNOWN STATEMENT ?'],
	])('hides strings in %s', (_, createCommand, expected) => {
		warn(createCommand);

		expect(messages()).toHaveLength(1);
		expect(messages()[0].split(': ')[1]).toBe(expected);
	});

	test('hides a string that starts before the cut of a long part', () => {
		warn(`CREATE VIEW shop.v ${'WORD '.repeat(39)}'secret'`);

		expect(messages()[0]).toMatch(/WORD \?$/);
	});

	test('shortens a long part', () => {
		warn(`CREATE VIEW shop.v ${'WORD '.repeat(100)} AS SELECT 1`);

		expect(messages()[0].length).toBeLessThan(320);
	});
});
