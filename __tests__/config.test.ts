/**
 * @jest-environment node
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ConfigFile, SandboxConfig, StylingConfig } from '../app/config';

type ConfigModule = typeof import('../app/config');

const zod: typeof import('zod') = jest.requireActual('zod');
const znv: typeof import('znv') = jest.requireActual('znv');

jest.doMock('zod', () => zod);
jest.doMock('znv', () => znv);

const originalEnv: NodeJS.ProcessEnv = process.env;
const directory: string = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-flow-config-'));
const configPath: string = path.join(directory, 'config.json');

const makeEntry = (name: string): ConfigFile['databaseConfigs'][number] => ({
	name,
	config: {
		connectionSettings: { url: `http://file-${name}:8123`, username: 'file-user', password: 'file-password' },
		targetDatabases: [name],
		presentationDatabase: name,
	},
});

const loadFile = (content: unknown, env: Record<string, string>): ConfigModule => {
	fs.writeFileSync(configPath, JSON.stringify(content));

	process.env = { ...originalEnv, NODE_ENV: 'production', CHF_CONFIG_PATH: configPath, ...env };

	jest.resetModules();

	return jest.requireActual<ConfigModule>('../app/config');
};

const loadEntries = (entries: unknown[], env: Record<string, string>): ConfigModule =>
	loadFile({ databaseConfigs: entries }, env);

const loadConfig = (names: string[], env: Record<string, string>): ConfigModule =>
	loadEntries(names.map(makeEntry), env);

const envDatabase = (name: string): Record<string, string> => ({
	CHF_DB_URL: 'http://from-env:8123',
	CHF_DB_USERNAME: 'env-user',
	CHF_DB_NAME: name,
});

const namesOf = (config: ConfigModule): string[] => config.getConfig().databaseConfigs.map((entry) => entry.name);

afterAll(() => {
	process.env = originalEnv;
	fs.rmSync(directory, { recursive: true, force: true });
});

describe('database configs from env and file', () => {
	test('the env database is listed before the file databases', () => {
		const config = loadConfig(['first', 'second'], envDatabase('from_env'));

		expect(namesOf(config)).toEqual(['from_env', 'first', 'second']);
	});

	test('the env database replaces a file entry with the same name', () => {
		const config = loadConfig(['first', 'shared'], envDatabase('shared'));

		expect(namesOf(config)).toEqual(['shared', 'first']);
		expect(config.getDatabaseConfigs().get('shared')).toEqual({
			connectionSettings: { url: 'http://from-env:8123', username: 'env-user', password: '' },
			targetDatabases: ['shared'],
			presentationDatabase: 'shared',
		});
	});

	test('CHF_DB_CONFIG_NAME decides which file entry is replaced', () => {
		const config = loadConfig(['db', 'alias'], { ...envDatabase('db'), CHF_DB_CONFIG_NAME: 'alias' });

		expect(namesOf(config)).toEqual(['alias', 'db']);
		expect(config.getDatabaseConfigs().get('alias')?.connectionSettings.url).toBe('http://from-env:8123');
		expect(config.getDatabaseConfigs().get('db')?.connectionSettings.url).toBe('http://file-db:8123');
	});

	test('file entries are kept as they are without an env database', () => {
		const config = loadConfig(['first', 'second'], {});

		expect(namesOf(config)).toEqual(['first', 'second']);
	});
});

describe('MCP token', () => {
	const tokenOf = (mcpConfig: object, env: Record<string, string>): string | undefined =>
		loadFile({ mcpConfig }, env).getConfig().mcpConfig.token;

	test('an empty env var loads and is kept, so the endpoint can refuse it', () => {
		expect(tokenOf({ enabled: true }, { CHF_MCP_TOKEN: '' })).toBe('');
	});

	test('an empty env var is not replaced by the token from the file', () => {
		expect(tokenOf({ token: 'from-file' }, { CHF_MCP_TOKEN: '' })).toBe('');
	});

	test('an empty token in the file is kept', () => {
		expect(tokenOf({ token: '' }, {})).toBe('');
	});

	test('no token anywhere means no token', () => {
		expect(tokenOf({ enabled: true }, {})).toBeUndefined();
	});
});

describe('incomplete env database', () => {
	let consoleError: jest.SpyInstance;

	beforeEach(() => {
		consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
	});

	afterEach(() => {
		consoleError.mockRestore();
	});

	test.each([
		[['CHF_DB_URL'], 'CHF_DB_URL'],
		[['CHF_DB_USERNAME'], 'CHF_DB_USERNAME'],
		[['CHF_DB_NAME'], 'CHF_DB_NAME'],
		[['CHF_DB_USERNAME', 'CHF_DB_NAME'], 'CHF_DB_USERNAME, CHF_DB_NAME'],
	])('without %j it is skipped and logged', (removed, missing) => {
		const env = envDatabase('from_env');
		removed.forEach((key) => delete env[key]);

		const config = loadConfig(['ok'], env);

		expect(namesOf(config)).toEqual(['ok']);
		expect(consoleError).toHaveBeenCalledWith(
			`Skipping database config from environment variables: missing ${missing}.`,
		);
	});

	test('nothing is logged when no env database is set', () => {
		const config = loadConfig(['ok'], {});

		expect(namesOf(config)).toEqual(['ok']);
		expect(consoleError).not.toHaveBeenCalled();
	});
});

describe('invalid database configs', () => {
	const valid = makeEntry('db').config;
	const { url, username, password } = valid.connectionSettings;

	let consoleError: jest.SpyInstance;

	beforeEach(() => {
		consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
	});

	afterEach(() => {
		consoleError.mockRestore();
	});

	test.each([
		['no config', undefined, 'connectionSettings.url is empty, targetDatabases is empty'],
		['no connectionSettings', { ...valid, connectionSettings: undefined }, 'connectionSettings.url is empty'],
		[
			'an empty url',
			{ ...valid, connectionSettings: { url: '', username, password } },
			'connectionSettings.url is empty',
		],
		[
			'an empty username',
			{ ...valid, connectionSettings: { url, username: '', password } },
			'connectionSettings.username is empty',
		],
		['no targetDatabases', { ...valid, targetDatabases: undefined }, 'targetDatabases is empty'],
		['empty targetDatabases', { ...valid, targetDatabases: [] }, 'targetDatabases is empty'],
		['targetDatabases as a string', { ...valid, targetDatabases: 'db' }, 'targetDatabases is empty'],
	])('an entry with %s is skipped and logged', (_, config, problems) => {
		const loaded = loadEntries([{ name: 'broken', config }, makeEntry('ok')], {});

		expect(namesOf(loaded)).toEqual(['ok']);
		expect(consoleError).toHaveBeenCalledWith(`Skipping database config "broken": ${problems}.`);
	});

	test('an entry without a name is skipped and logged', () => {
		const loaded = loadEntries([{ config: valid }], {});

		expect(namesOf(loaded)).toEqual([]);
		expect(consoleError).toHaveBeenCalledWith('Skipping database config "": name is empty.');
	});

	test('only the first entry with a name is kept', () => {
		const second = { ...valid, targetDatabases: ['other'] };
		const loaded = loadEntries([makeEntry('db'), { name: 'db', config: second }], {});

		expect(namesOf(loaded)).toEqual(['db']);
		expect(loaded.getDatabaseConfigs().get('db')?.targetDatabases).toEqual(['db']);
		expect(consoleError).toHaveBeenCalledWith('Skipping database config "db": name is already used.');
	});

	test('a skipped entry does not take its name', () => {
		const broken = { ...valid, targetDatabases: [] };
		const loaded = loadEntries([{ name: 'db', config: broken }, makeEntry('db')], {});

		expect(namesOf(loaded)).toEqual(['db']);
		expect(consoleError).toHaveBeenCalledTimes(1);
	});

	test.each([
		['an empty password', { url, username, password: '' }],
		['no username', { url, password }],
	])('an entry with %s is kept', (_, connectionSettings) => {
		const loaded = loadEntries([{ name: 'db', config: { ...valid, connectionSettings } }], {});

		expect(namesOf(loaded)).toEqual(['db']);
		expect(consoleError).not.toHaveBeenCalled();
	});
});

describe('client certificate settings', () => {
	const valid = makeEntry('db').config;
	const connection = { url: 'https://clickhouse:8443', username: 'flow' };
	const tls = { certPath: '/certs/client.crt', keyPath: '/certs/client.key' };

	const httpsEnv = (env: Record<string, string>): Record<string, string> => ({
		...envDatabase('db'),
		CHF_DB_URL: connection.url,
		...env,
	});

	let consoleError: jest.SpyInstance;

	beforeEach(() => {
		consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
	});

	afterEach(() => {
		consoleError.mockRestore();
	});

	test('a file entry keeps its paths', () => {
		const connectionSettings = { ...connection, tls };
		const loaded = loadEntries([{ name: 'db', config: { ...valid, connectionSettings } }], {});

		expect(loaded.getDatabaseConfigs().get('db')?.connectionSettings.tls).toEqual(tls);
		expect(consoleError).not.toHaveBeenCalled();
	});

	test.each([
		['an empty object', {}],
		['both paths empty', { certPath: '', keyPath: '' }],
		['both paths null', { certPath: null, keyPath: null }],
		['null', null],
	])('tls set to %s means no client certificate, also on an http url', (_, settings) => {
		const connectionSettings = { ...connection, url: 'http://clickhouse:8123', tls: settings };
		const loaded = loadEntries([{ name: 'db', config: { ...valid, connectionSettings } }], {});

		expect(namesOf(loaded)).toEqual(['db']);
		expect(loaded.getDatabaseConfigs().get('db')?.connectionSettings.tls).toBeFalsy();
		expect(consoleError).not.toHaveBeenCalled();
	});

	test('connections of every mode load together, next to a broken one', () => {
		const connections: [string, object][] = [
			['http', { url: 'http://clickhouse:8123', username: 'flow', password: 'secret' }],
			['http without password', { url: 'http://clickhouse:8123', username: 'flow' }],
			['tls', { ...connection, password: 'secret' }],
			['mtls', { ...connection, password: 'secret', tls }],
			['mtls certificate auth', { ...connection, tls }],
			['broken', { ...connection, tls: { certPath: tls.certPath } }],
		];
		const entries = connections.map(([name, connectionSettings]) => ({
			name,
			config: { ...valid, connectionSettings },
		}));
		const loaded = loadEntries(entries, {});

		expect(namesOf(loaded)).toEqual(['http', 'http without password', 'tls', 'mtls', 'mtls certificate auth']);
		expect(consoleError).toHaveBeenCalledTimes(1);
		expect(consoleError).toHaveBeenCalledWith(
			'Skipping database config "broken": connectionSettings.tls.keyPath is empty.',
		);
	});

	test.each([
		['no certPath', connection.url, { keyPath: tls.keyPath }, 'connectionSettings.tls.certPath is empty'],
		['no keyPath', connection.url, { certPath: tls.certPath }, 'connectionSettings.tls.keyPath is empty'],
		['an empty keyPath', connection.url, { ...tls, keyPath: '' }, 'connectionSettings.tls.keyPath is empty'],
		['tls as a string', connection.url, '/certs', 'connectionSettings.tls is not an object'],
		['an http url', 'http://clickhouse:8123', tls, 'connectionSettings.tls requires an https:// url'],
	])('an entry with %s is skipped and logged', (_, url, settings, problem) => {
		const connectionSettings = { ...connection, url, tls: settings };
		const loaded = loadEntries([{ name: 'broken', config: { ...valid, connectionSettings } }], {});

		expect(namesOf(loaded)).toEqual([]);
		expect(consoleError).toHaveBeenCalledWith(`Skipping database config "broken": ${problem}.`);
	});

	test('the env database takes its paths from the env', () => {
		const loaded = loadEntries([], httpsEnv({ CHF_DB_TLS_CERT_PATH: tls.certPath, CHF_DB_TLS_KEY_PATH: tls.keyPath }));

		expect(loaded.getDatabaseConfigs().get('db')?.connectionSettings.tls).toEqual(tls);
	});

	test.each([
		['unset', {}],
		['empty', { CHF_DB_TLS_CERT_PATH: '', CHF_DB_TLS_KEY_PATH: '' }],
	])('the env database has no tls settings when the variables are %s', (_, env: Record<string, string>) => {
		const loaded = loadEntries([], httpsEnv(env));

		expect(loaded.getDatabaseConfigs().get('db')?.connectionSettings).not.toHaveProperty('tls');
	});

	test.each([
		['CHF_DB_TLS_CERT_PATH', 'keyPath'],
		['CHF_DB_TLS_KEY_PATH', 'certPath'],
	])('the env database is skipped when only %s is set', (variable, missing) => {
		const loaded = loadEntries([], httpsEnv({ [variable]: '/certs/file' }));

		expect(namesOf(loaded)).toEqual([]);
		expect(consoleError).toHaveBeenCalledWith(
			`Skipping database config "db": connectionSettings.tls.${missing} is empty.`,
		);
	});
});

describe('badly shaped config files', () => {
	let consoleError: jest.SpyInstance;

	beforeEach(() => {
		consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
	});

	afterEach(() => {
		consoleError.mockRestore();
	});

	test.each([null, [], 'text', 5])('a file containing %j is ignored and logged', (content) => {
		const config = loadFile(content, envDatabase('from_env'));

		expect(namesOf(config)).toEqual(['from_env']);
		expect(consoleError).toHaveBeenCalledWith(`Ignoring config file ${configPath}: expected a JSON object.`);
	});

	test.each([{}, 'text', 5])('databaseConfigs set to %j is ignored and logged', (databaseConfigs) => {
		const config = loadFile({ databaseConfigs }, envDatabase('from_env'));

		expect(namesOf(config)).toEqual(['from_env']);
		expect(consoleError).toHaveBeenCalledWith('Ignoring databaseConfigs: expected an array.');
	});

	test.each([null, [], 'text', 5])('a database config of %j is skipped and logged', (entry) => {
		const config = loadEntries([entry, makeEntry('ok')], envDatabase('from_env'));

		expect(namesOf(config)).toEqual(['from_env', 'ok']);
		expect(consoleError).toHaveBeenCalledWith('Skipping database config at index 0: expected an object.');
	});

	test.each(['exportConfig', 'canvasConfig', 'stylingConfig', 'columnLineageConfig'] as const)(
		'a %s that is not an object is replaced by the defaults',
		(section) => {
			const defaults = loadFile({}, {}).getConfig()[section];
			const config = loadFile({ [section]: 'text' }, {});

			expect(config.getConfig()[section]).toEqual(defaults);
			expect(consoleError).toHaveBeenCalledWith(`Ignoring ${section}: expected an object.`);
		},
	);
});

describe('styling config', () => {
	const defaults: StylingConfig = {
		joinEdgeStyle: 'DASHED',
		distributedEdgeStyle: 'DOTTED',
		influenceEdgeStyle: 'NONE',
		engineArgumentsStyle: 'SHORTEN_LONG',
		materializedViewStyle: 'AS_SELECT',
	};

	const loadStyling = (section: unknown, env: Record<string, string> = {}): StylingConfig =>
		loadFile({ stylingConfig: section }, env).getConfig().stylingConfig;

	test('values missing in the file have defaults', () => {
		expect(loadStyling(undefined)).toEqual(defaults);
		expect(loadStyling({ joinEdgeStyle: 'COMMON' })).toEqual({ ...defaults, joinEdgeStyle: 'COMMON' });
	});

	test('NONE hid edges in older versions: it is replaced by the default, with a warning', () => {
		const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

		expect(loadStyling({ joinEdgeStyle: 'NONE', distributedEdgeStyle: 'NONE' })).toEqual(defaults);
		expect(warn.mock.calls).toEqual([
			['Ignoring NONE as stylingConfig.joinEdgeStyle: these edges can no longer be hidden, using DASHED.'],
			['Ignoring NONE as stylingConfig.distributedEdgeStyle: these edges can no longer be hidden, using DOTTED.'],
		]);

		const env = { CHF_STYLING_JOIN_EDGE_STYLE: 'NONE', CHF_STYLING_DISTRIBUTED_EDGE_STYLE: 'NONE' };

		expect(loadStyling({ joinEdgeStyle: 'COMMON' }, env)).toEqual(defaults);
		warn.mockRestore();
	});

	test('is read from the file', () => {
		const section: StylingConfig = {
			joinEdgeStyle: 'COMMON',
			distributedEdgeStyle: 'DASHED',
			influenceEdgeStyle: 'DASHED',
			engineArgumentsStyle: 'ROWS',
			materializedViewStyle: 'CREATE_COMMAND',
		};

		expect(loadStyling(section)).toEqual(section);
	});

	test.each<[string, keyof StylingConfig, string[]]>([
		['CHF_STYLING_JOIN_EDGE_STYLE', 'joinEdgeStyle', ['COMMON', 'DASHED']],
		['CHF_STYLING_DISTRIBUTED_EDGE_STYLE', 'distributedEdgeStyle', ['COMMON', 'DASHED', 'DOTTED']],
		['CHF_STYLING_INFLUENCE_EDGE_STYLE', 'influenceEdgeStyle', ['NONE', 'COMMON', 'DASHED', 'DOTTED']],
		['CHF_STYLING_ENGINE_ARGUMENTS_STYLE', 'engineArgumentsStyle', ['SHORTEN_LONG', 'SHORTEN_ALL', 'FULL', 'ROWS']],
		['CHF_STYLING_MATERIALIZED_VIEW_STYLE', 'materializedViewStyle', ['ROWS', 'AS_SELECT', 'CREATE_COMMAND']],
	])('%s wins over %s in the file', (variable, key, styles) => {
		styles.forEach((style) => {
			expect(loadStyling({ [key]: 'from-file' }, { [variable]: style })).toEqual({ ...defaults, [key]: style });
		});
	});
});

describe('column lineage config', () => {
	const loadMaxSteps = (section: unknown, env: Record<string, string> = {}): number =>
		loadFile({ columnLineageConfig: section }, env).getConfig().columnLineageConfig.maxSteps;

	test('the env variable wins over the file, and the file over the default', () => {
		expect(loadMaxSteps(undefined)).toBe(100_000);
		expect(loadMaxSteps({ maxSteps: 500 })).toBe(500);
		expect(loadMaxSteps({ maxSteps: 500 }, { CHF_COLUMN_LINEAGE_MAX_STEPS: '700' })).toBe(700);
	});

	test.each([0, -1, 1.5, '500', true])(
		'maxSteps of %j is ignored and logged, so there is always a limit',
		(maxSteps) => {
			const consoleError: jest.SpyInstance = jest.spyOn(console, 'error').mockImplementation(() => {});

			expect(loadMaxSteps({ maxSteps })).toBe(100_000);
			expect(consoleError).toHaveBeenCalledWith(
				'Ignoring columnLineageConfig.maxSteps: expected a positive whole number.',
			);

			consoleError.mockRestore();
		},
	);
});

describe('sandbox config', () => {
	const complete = {
		enabled: true,
		connectionSettings: { url: 'https://file-host:8443', username: 'file-user', password: 'file-password' },
		database: 'file_db',
	};

	const loadSandbox = (section: unknown, env: Record<string, string> = {}): SandboxConfig =>
		loadFile({ sandboxConfig: section }, env).getConfig().sandboxConfig;

	let logged: jest.SpyInstance;

	beforeEach(() => {
		logged = jest.spyOn(console, 'error').mockImplementation(() => {});
	});

	afterEach(() => {
		logged.mockRestore();
	});

	test('is off by default', () => {
		expect(loadSandbox(undefined)).toMatchObject({ enabled: false, lifetimeMinutes: 120, requestTimeoutSeconds: 30 });
		expect(loadSandbox({ ...complete, enabled: undefined }).enabled).toBe(false);
		expect(logged).not.toHaveBeenCalled();
	});

	test('is read from the file', () => {
		const section = {
			...complete,
			lifetimeMinutes: 5,
			requestTimeoutSeconds: 60,
			allowRealData: false,
			allowComputedNames: true,
			allowUnsafeSqlFunctions: true,
			allowExecutableFunctions: true,
			allowWebAssemblyFunctions: true,
			allowFileFunctions: true,
			allowAiFunctions: true,
			allowSerialIds: true,
			maxRows: 50,
			replaceLogTables: true,
			replaceMemoryTables: true,
			clickhouseSettings: { allow_suspicious_codecs: 1 },
		};

		expect(loadSandbox(section)).toEqual(section);
	});

	test('env variables win over the file', () => {
		const env: Record<string, string> = {
			CHF_SANDBOX_DB_URL: 'https://env-host:8443',
			CHF_SANDBOX_DB_USERNAME: 'env-user',
			CHF_SANDBOX_DB_PASSWORD: 'env-password',
			CHF_SANDBOX_DB_NAME: 'env_db',
			CHF_SANDBOX_DB_TLS_CERT_PATH: '/cert',
			CHF_SANDBOX_DB_TLS_KEY_PATH: '/key',
			CHF_SANDBOX_LIFETIME_MINUTES: '1.5',
			CHF_SANDBOX_REQUEST_TIMEOUT_SECONDS: '90',
			CHF_SANDBOX_ALLOW_REAL_DATA: 'false',
			CHF_SANDBOX_ALLOW_COMPUTED_NAMES: 'true',
			CHF_SANDBOX_ALLOW_UNSAFE_SQL_FUNCTIONS: 'true',
			CHF_SANDBOX_ALLOW_EXECUTABLE_FUNCTIONS: 'true',
			CHF_SANDBOX_ALLOW_WEB_ASSEMBLY_FUNCTIONS: 'true',
			CHF_SANDBOX_ALLOW_FILE_FUNCTIONS: 'false',
			CHF_SANDBOX_ALLOW_AI_FUNCTIONS: 'true',
			CHF_SANDBOX_ALLOW_SERIAL_IDS: 'true',
			CHF_SANDBOX_MAX_ROWS: '25',
			CHF_SANDBOX_REPLACE_LOG_TABLES: 'true',
			CHF_SANDBOX_REPLACE_MEMORY_TABLES: 'false',
			CHF_SANDBOX_CLICKHOUSE_SETTINGS: '{"allow_suspicious_codecs": 1, "max_threads": "2", "async_insert": true}',
		};

		expect(
			loadSandbox(
				{
					...complete,
					allowFileFunctions: true,
					replaceMemoryTables: true,
					clickhouseSettings: { max_memory_usage: 1 },
				},
				env,
			),
		).toEqual({
			enabled: true,
			connectionSettings: {
				url: 'https://env-host:8443',
				username: 'env-user',
				password: 'env-password',
				tls: { certPath: '/cert', keyPath: '/key' },
			},
			database: 'env_db',
			lifetimeMinutes: 1.5,
			requestTimeoutSeconds: 90,
			allowRealData: false,
			allowComputedNames: true,
			allowUnsafeSqlFunctions: true,
			allowExecutableFunctions: true,
			allowWebAssemblyFunctions: true,
			allowFileFunctions: false,
			allowAiFunctions: true,
			allowSerialIds: true,
			maxRows: 25,
			replaceLogTables: true,
			replaceMemoryTables: false,
			clickhouseSettings: { allow_suspicious_codecs: 1, max_threads: '2', async_insert: true },
		});
	});

	test('can be set up and switched off by env variables alone', () => {
		const env: Record<string, string> = {
			CHF_SANDBOX_ENABLED: 'true',
			CHF_SANDBOX_DB_URL: 'http://env-host:8123',
			CHF_SANDBOX_DB_USERNAME: 'env-user',
			CHF_SANDBOX_DB_NAME: 'env_db',
		};

		expect(loadSandbox(undefined, env).enabled).toBe(true);
		expect(loadSandbox(complete, { CHF_SANDBOX_ENABLED: 'false' }).enabled).toBe(false);
	});

	test.each<[string, Record<string, unknown>, string]>([
		['a url', { connectionSettings: { username: 'u', password: '' } }, 'connectionSettings.url is empty'],
		['a user', { connectionSettings: { url: 'http://h', password: '' } }, 'connectionSettings.username is empty'],
		['a connection', { connectionSettings: 'http://h' }, 'connectionSettings.url is empty'],
		['a database', { database: '' }, 'database is empty'],
		['a positive lifetime', { lifetimeMinutes: 0 }, 'lifetimeMinutes is not a positive number'],
		['a positive timeout', { requestTimeoutSeconds: 0 }, 'requestTimeoutSeconds is not a positive whole number'],
		['a whole number of rows', { maxRows: 1.5 }, 'maxRows is not a positive whole number'],
		['a yes or no about real data', { allowRealData: 'no' }, 'allowRealData is not true or false'],
		['a yes or no about files', { allowFileFunctions: 'no' }, 'allowFileFunctions is not true or false'],
		['a yes or no', { replaceLogTables: 'no' }, 'replaceLogTables is not true or false'],
		['an object of settings', { clickhouseSettings: ['max_threads'], database: '' }, 'clickhouseSettings is not'],
		['a value for every setting', { clickhouseSettings: { max_threads: null } }, 'clickhouseSettings is not'],
		[
			'a complete certificate',
			{ connectionSettings: { ...complete.connectionSettings, tls: { certPath: '/cert' } } },
			'connectionSettings.tls.keyPath is empty',
		],
	])('is off and says why without %s', (_, section, problem) => {
		expect(loadSandbox({ ...complete, ...section }).enabled).toBe(false);
		expect(logged).toHaveBeenCalledWith(expect.stringContaining(problem));
	});

	test('blank tls settings are ignored, and a section of the wrong shape is off', () => {
		const tls = { certPath: '', keyPath: '' };

		expect(loadSandbox({ ...complete, connectionSettings: { ...complete.connectionSettings, tls } })).toEqual({
			...complete,
			lifetimeMinutes: 120,
			requestTimeoutSeconds: 30,
			allowRealData: true,
			allowComputedNames: false,
			allowUnsafeSqlFunctions: false,
			allowExecutableFunctions: false,
			allowWebAssemblyFunctions: false,
			allowFileFunctions: false,
			allowAiFunctions: false,
			allowSerialIds: false,
			maxRows: 1000,
			replaceLogTables: false,
			replaceMemoryTables: false,
			clickhouseSettings: {},
		});
		expect(loadSandbox('on').enabled).toBe(false);
	});

	test.each(['false', 'true', 1])('is not enabled by the non-boolean %p', (enabled) => {
		expect(loadSandbox({ ...complete, enabled }).enabled).toBe(false);
	});
});
