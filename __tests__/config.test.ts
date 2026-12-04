import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ConfigFile } from '../app/config';

type ConfigModule = typeof import('../app/config');

const originalEnv: NodeJS.ProcessEnv = process.env;
const directory: string = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-flow-config-'));
const configPath: string = path.join(directory, 'config.json');

const makeEntry = (name: string): ConfigFile['databaseConfigs'][number] => ({
	name,
	config: {
		connectionSettings: { url: `http://file-${name}:8123`, username: 'file-user', password: 'file-password' },
		targetDatabases: [name],
		presentationDatabase: name,
		respectJoins: false,
	},
});

const loadConfig = (names: string[], env: Record<string, string>): ConfigModule => {
	fs.writeFileSync(configPath, JSON.stringify({ databaseConfigs: names.map(makeEntry) }));

	process.env = { ...originalEnv, NODE_ENV: 'production', CHF_CONFIG_PATH: configPath, ...env };

	jest.resetModules();

	return jest.requireActual<ConfigModule>('../app/config');
};

const envDatabase = (name: string): Record<string, string> => ({
	CHF_DB_URL: 'http://from-env:8123',
	CHF_DB_USERNAME: 'env-user',
	CHF_DB_NAME: name,
});

const namesOf = (config: ConfigModule): string[] => config.getConfig().databaseConfigs.map((entry) => entry.name);

describe('database configs from env and file', () => {
	afterAll(() => {
		process.env = originalEnv;
		fs.rmSync(directory, { recursive: true, force: true });
	});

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
			respectJoins: true,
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
