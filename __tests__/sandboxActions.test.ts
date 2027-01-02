/**
 * @jest-environment node
 */
jest.mock('../app/config', () => ({ getConfig: jest.fn(), getDatabaseConfigs: jest.fn() }));
jest.mock('../app/db', () => ({ createClient: jest.fn(), executeQuery: jest.fn() }));
jest.mock('../app/db/tables', () => ({ getTables: jest.fn() }));
jest.mock('../app/db/columns', () => ({ getColumns: jest.fn() }));
jest.mock('../app/sandbox/session', () => ({
	...jest.requireActual<object>('../app/sandbox/session'),
	SandboxSession: jest.fn(),
}));

import { getAppSettings } from '../app/actions';
import { getConfig, getDatabaseConfigs, type ConfigFile, type DatabaseConfig } from '../app/config';
import { createClient, executeQuery, type ClickHouseClient } from '../app/db';
import { getColumns } from '../app/db/columns';
import { getTables, type ChTable } from '../app/db/tables';
import {
	closeSandbox,
	copySandboxRows,
	copySandboxText,
	deleteSandboxRows,
	insertSandboxRows,
	openSandbox,
	readSandboxTable,
} from '../app/sandbox/actions';
import { POST } from '../app/sandbox/close/route';
import { SandboxGoneError, SandboxSession } from '../app/sandbox/session';

const id = '1797781524_91ade9cf';

const makeObject = (name: string, engine: string, createCommand: string, asSelect: string | null = null): ChTable => ({
	database: 'd',
	name,
	uuid: '',
	engine,
	engineFull: engine === 'View' ? '' : `${engine} ORDER BY id`,
	createCommand,
	asSelect,
	hasOwnData: true,
	hasStats: true,
	partitionKey: '',
	sortingKey: '',
	primaryKey: '',
	samplingKey: '',
});

const session = {
	innerTables: new Map<string, string>(),
	open: jest.fn(),
	close: jest.fn(),
	read: jest.fn(),
	insert: jest.fn(),
	copyText: jest.fn(),
	copyRows: jest.fn(),
	deleteRows: jest.fn(),
	drop: jest.fn(),
	sweep: jest.fn(),
};

const enable = (enabled: boolean, allowRealData = true): void => {
	jest.mocked(getConfig).mockReturnValue({
		sandboxConfig: {
			enabled,
			connectionSettings: { url: 'http://secret-host:8123', username: 'secret-user', password: 'secret-password' },
			database: 'secret_db',
			lifetimeMinutes: 120,
			requestTimeoutSeconds: 30,
			allowRealData,
			maxRows: 1000,
			replaceLogTables: true,
			replaceMemoryTables: true,
			clickhouseSettings: {},
		},
	} as ConfigFile);
};

beforeEach(() => {
	Object.values(session).forEach((member) => (member instanceof Map ? member.clear() : member.mockReset()));
	session.sweep.mockResolvedValue(undefined);
	jest.mocked(SandboxSession).mockImplementation(() => session as unknown as SandboxSession);
	jest.mocked(createClient).mockReturnValue({ close: jest.fn() } as unknown as ClickHouseClient);
	jest
		.mocked(getDatabaseConfigs)
		.mockReturnValue(new Map([['shown', { targetDatabases: ['d'] } as unknown as DatabaseConfig]]));
	jest.mocked(getColumns).mockResolvedValue([]);
	jest.mocked(getTables).mockResolvedValue([
		makeObject('a', 'MergeTree', 'CREATE TABLE d.a (`id` UInt64) ENGINE = MergeTree ORDER BY id'),
		makeObject('v', 'View', 'CREATE VIEW d.v (`id` UInt64) AS SELECT id FROM d.a', 'SELECT id FROM d.a'),
		makeObject('ping', 'URL', "CREATE TABLE d.ping (`id` UInt64) ENGINE = URL('http://host', CSV)"),
		{
			...makeObject('all', 'Distributed', "CREATE TABLE d.all (`id` UInt64) ENGINE = Distributed('c', 'd', 'a')"),
			engineFull: "Distributed('c', 'd', 'a')",
		},
	]);
	jest.spyOn(console, 'error').mockImplementation(() => {});
	enable(true);
});

afterEach(() => {
	jest.restoreAllMocks();
});

describe('openSandbox', () => {
	test('plans the lineage of the table, and removes expired sandboxes', async () => {
		session.open.mockImplementation(async (compose) => {
			const { steps } = compose({
				id,
				database: 'box',
				connectionSettings: {},
				supportsRowIds: true,
				customFunctions: [],
				permissions: {},
			});

			return { id, objects: steps.map((step: { object: string }) => step.object) };
		});

		expect(await openSandbox('shown', 'd.v')).toEqual({ ok: true, sandbox: { id, objects: ['d.a', 'd.v'] } });
		expect(session.sweep).toHaveBeenCalled();
	});

	test('opens the lineage of the local table from a Distributed table', async () => {
		session.open.mockImplementation(async (compose) => {
			const { steps } = compose({
				id,
				database: 'box',
				connectionSettings: {},
				supportsRowIds: true,
				customFunctions: [],
				permissions: {},
			});

			return { id, objects: steps.map((step: { object: string }) => step.object) };
		});

		expect(await openSandbox('shown', 'd.all')).toEqual({ ok: true, sandbox: { id, objects: ['d.a', 'd.v'] } });
	});

	test.each(['d.ping', 'd.missing'])('refuses %s, which does not qualify', async (table) => {
		expect(await openSandbox('shown', table)).toMatchObject({ ok: false, error: expect.stringContaining(table) });
		expect(session.open).not.toHaveBeenCalled();
	});

	test('refuses an unknown database configuration', async () => {
		expect(await openSandbox('hidden', 'd.a')).toMatchObject({ ok: false });
	});
});

describe('copySandboxRows', () => {
	beforeEach(() => {
		session.copyRows.mockResolvedValue({ viewFailure: null, reloadFailures: [] });
		jest.mocked(executeQuery).mockResolvedValue([{ engine: 'MergeTree' }]);
	});

	test.each([
		['d.a', 'a'],
		['d.b.c', 'b.c'],
	])('reads the real table %s through the connection of the shown database', async (name, table) => {
		expect(await copySandboxRows('shown', id, name, 100)).toEqual({ ok: true, problems: [] });
		expect(session.copyRows.mock.calls).toEqual([
			[id, name, { client: expect.anything(), table: { database: 'd', table }, engine: 'MergeTree', limit: 100 }],
		]);
	});

	test('reads nothing when real data is not allowed', async () => {
		enable(true, false);

		expect(await copySandboxRows('shown', id, 'd.a', 100)).toEqual({
			ok: false,
			gone: false,
			error: 'Copying real rows is turned off in the ch-flow config.',
		});
		expect(createClient).not.toHaveBeenCalled();
		expect(session.copyRows).not.toHaveBeenCalled();
	});

	test('tells why the rows were not copied', async () => {
		session.copyRows.mockRejectedValue(new Error('Not enough privileges.'));

		expect(await copySandboxRows('shown', id, 'd.a', 1000)).toEqual({
			ok: true,
			problems: ['d.a was not copied. Not enough privileges.'],
		});
	});

	test('rows are reported as copied when a view or a dictionary fails', async () => {
		session.copyRows.mockResolvedValue({
			viewFailure: 'd.v failed: bad value',
			reloadFailures: ['Could not reload the dictionary d.dict.'],
		});

		expect(await copySandboxRows('shown', id, 'd.a', 1000)).toEqual({
			ok: true,
			problems: [
				'd.a has the copied rows, but no view processed them. d.v failed: bad value',
				'Could not reload the dictionary d.dict.',
			],
		});
	});

	test.each(['Kafka', 'RabbitMQ', 'NATS', 'S3Queue'])('does not consume the messages of %s', async (engine) => {
		jest.mocked(executeQuery).mockResolvedValue([{ engine }]);

		expect(await copySandboxRows('shown', id, 'd.a', 5)).toEqual({
			ok: true,
			problems: [`d.a was not copied. Reading a ${engine} table would consume its messages.`],
		});
		expect(session.copyRows).not.toHaveBeenCalled();
	});

	test('reads only the databases that are shown', async () => {
		expect(await copySandboxRows('shown', id, 'system.users', 5)).toEqual({
			ok: true,
			problems: ['system.users was not copied. It is not one of the tables shown here.'],
		});
		expect(executeQuery).not.toHaveBeenCalled();
	});

	test.each([0, -1, 1.5, 1001, null, '1; DROP TABLE d.a'])('refuses %s as a number of rows', async (limit) => {
		expect(await copySandboxRows('shown', id, 'd.a', limit as number)).toMatchObject({ ok: false });
		expect(session.copyRows).not.toHaveBeenCalled();
	});

	test('tells when the sandbox is gone', async () => {
		session.copyRows.mockRejectedValue(new SandboxGoneError());

		expect(await copySandboxRows('shown', id, 'd.a', 5)).toMatchObject({ ok: false, gone: true });
	});
});

test('rows and row ids are sent as text in an object, because server actions refuse very long lists', async () => {
	session.insert.mockResolvedValue({ viewFailure: null, reloadFailures: [] });
	await insertSandboxRows(id, 'd.a', { rows: '[{"id":"1"},{"id":null}]' });
	await deleteSandboxRows(id, 'd.a', { rowIds: 'all/1/0,all/1/1' });
	await copySandboxText(id, 'd.a', { rowIds: 'all/1/0,all/1/1' });
	await copySandboxText(id, 'd.a', null, { values: '{"min":"1","max":null}' });

	expect(session.insert).toHaveBeenCalledWith(id, 'd.a', [{ id: '1' }, { id: null }]);
	expect(session.deleteRows).toHaveBeenCalledWith(id, 'd.a', ['all/1/0', 'all/1/1']);
	expect(session.copyText.mock.calls).toEqual([
		[id, 'd.a', ['all/1/0', 'all/1/1'], {}],
		[id, 'd.a', null, { min: '1', max: null }],
	]);
});

describe('failures', () => {
	test('a sandbox that is gone is told apart from other errors', async () => {
		session.read.mockRejectedValueOnce(new SandboxGoneError()).mockRejectedValueOnce(new Error('Bad column'));

		expect(await readSandboxTable(id, 'd.a', false)).toMatchObject({ ok: false, gone: true });
		expect(await readSandboxTable(id, 'd.a', false)).toEqual({ ok: false, gone: false, error: 'Bad column' });
		expect(session.close).toHaveBeenCalledTimes(2);
	});

	test('a right that is missing on an inner table of a copy is named for the sandbox database', async () => {
		const message = 'Not enough privileges. Grant INSERT ON box.`.inner_id.tags.1`.';
		const failure = 'Not enough privileges. Grant INSERT ON box.*.';

		session.innerTables.set('.inner_id.tags.1', `chflow_sandbox_${id}_table_d::inner_id:tags:2`);
		session.insert.mockRejectedValue(Object.assign(new Error(message), { code: '497', type: 'ACCESS_DENIED' }));
		session.copyRows.mockRejectedValue(Object.assign(new Error(message), { code: '497', type: 'ACCESS_DENIED' }));
		jest.mocked(executeQuery).mockResolvedValue([{ engine: 'MergeTree' }]);

		expect(await insertSandboxRows(id, 'd.a', { rows: '[]' })).toMatchObject({ ok: false, error: failure });
		expect(await copySandboxRows('shown', id, 'd.a', 1)).toEqual({
			ok: true,
			problems: [`d.a was not copied. ${failure}`],
		});
	});

	test('nothing is done while the sandbox is off', async () => {
		enable(false);

		expect(await openSandbox('shown', 'd.a')).toMatchObject({ ok: false });
		expect(await closeSandbox(id)).toMatchObject({ ok: false });
		expect(SandboxSession).not.toHaveBeenCalled();
	});
});

describe('closing', () => {
	const post = (body: string): Promise<Response> =>
		POST(new Request('http://localhost:3000/sandbox/close', { method: 'POST', body }));

	test('the route drops the sandbox of a closed tab', async () => {
		expect((await post(id)).status).toBe(204);
		expect(session.drop).toHaveBeenCalledWith(id);
	});

	test('the route ignores anything that is not a sandbox id', async () => {
		await post('flow_test.raw_input');

		expect(session.drop).not.toHaveBeenCalled();
	});
});

describe('settings for the browser', () => {
	test('tell only whether the sandbox is enabled and may copy real data', async () => {
		enable(true, false);

		const settings = await getAppSettings();

		expect(settings).toMatchObject({ sandboxEnabled: true, sandboxAllowsRealData: false });
		expect(JSON.stringify(settings)).not.toContain('secret');
	});
});
