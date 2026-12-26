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
		['separate parts', 'CREATE VIEW shop.v ODD AS SELECT 1 FANCY\n  CLAUSE', ': ODD, 1 FANCY CLAUSE'],
		['strings', "CREATE VIEW shop.v TOKEN 'secret' AS SELECT 1", ': TOKEN ?'],
		['a string without an end', "CREATE VIEW shop.v TOKEN 'secret", '?'],
		[
			'the query of a dictionary',
			"CREATE DICTIONARY shop.v (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(QUERY 'SELECT 1 FANCY CLAUSE'))",
			': 1 FANCY CLAUSE',
		],
	])('describes %s', (_, createCommand, expected) => {
		warn(createCommand);

		expect(messages()).toEqual([expect.stringContaining(expected)]);
		expect(messages()[0]).not.toContain('secret');
	});

	test('shortens a long part', () => {
		warn(`CREATE VIEW shop.v ${'WORD '.repeat(100)} AS SELECT 1`);

		expect(messages()[0].length).toBeLessThan(320);
	});
});
