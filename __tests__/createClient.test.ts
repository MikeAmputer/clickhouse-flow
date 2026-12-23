/**
 * @jest-environment node
 */
import fs from 'fs';
import https from 'https';
import os from 'os';
import path from 'path';
import tls from 'tls';
import { createClient as createChClient } from '@clickhouse/client';
import { createClient, type ChConnectionSettings, type ChTlsSettings } from '../app/db';

jest.mock('@clickhouse/client', () => ({ ClickHouseClient: jest.fn(), createClient: jest.fn() }));

const url = 'https://clickhouse:8443';
const cert: Buffer = Buffer.from('cert');
const key: Buffer = Buffer.from('key');

const directory: string = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-flow-tls-'));
const tlsSettings: ChTlsSettings = {
	certPath: path.join(directory, 'client.crt'),
	keyPath: path.join(directory, 'client.key'),
};

const passedOptions = (): Parameters<typeof createChClient>[0] => jest.mocked(createChClient).mock.calls[0][0];

describe('createClient', () => {
	let createSecureContext: jest.SpyInstance;

	beforeAll(() => {
		fs.writeFileSync(tlsSettings.certPath, cert);
		fs.writeFileSync(tlsSettings.keyPath, key);
	});

	afterAll(() => {
		fs.rmSync(directory, { recursive: true, force: true });
	});

	beforeEach(() => {
		createSecureContext = jest.spyOn(tls, 'createSecureContext').mockReturnValue({} as tls.SecureContext);
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	test('passes only the credentials without tls settings', () => {
		createClient({ url, username: 'flow', password: 'secret' });

		expect(passedOptions()).toEqual({ url, database: 'system', username: 'flow', password: 'secret' });
		expect(createSecureContext).not.toHaveBeenCalled();
	});

	test('passes extra client options', () => {
		createClient({ url, username: 'flow', password: 'secret' }, { request_timeout: 5 });

		expect(passedOptions()).toMatchObject({ url, request_timeout: 5 });
	});

	test.each(['', undefined])('logs in as usual without tls settings when the password is %p', (password) => {
		createClient({ url, username: 'flow', password } as ChConnectionSettings);

		expect(passedOptions()).toEqual({ url, database: 'system', username: 'flow', password });
		expect(createSecureContext).not.toHaveBeenCalled();
	});

	test('presents the certificate through an agent when a password is set', () => {
		createClient({ url, username: 'flow', password: 'secret', tls: tlsSettings });

		const options = passedOptions();

		expect(options).toEqual({
			url,
			database: 'system',
			username: 'flow',
			password: 'secret',
			http_agent: expect.any(https.Agent),
		});
		expect((options?.http_agent as https.Agent).options).toMatchObject({ cert, key });
	});

	test.each(['', undefined])('logs in with the certificate when the password is %p', (password) => {
		jest.spyOn(tls, 'getCACertificates').mockReturnValue(['first root', 'second root']);

		createClient({ url, username: 'flow', password, tls: tlsSettings } as ChConnectionSettings);

		expect(passedOptions()).toEqual({
			url,
			database: 'system',
			username: 'flow',
			tls: { cert, key, ca_cert: Buffer.from('first root\nsecond root') },
		});
		expect(tls.getCACertificates).toHaveBeenCalledWith('default');
	});

	test.each(['certPath', 'keyPath'] as const)('reports a %s that cannot be read', (field) => {
		const settings: ChTlsSettings = { ...tlsSettings, [field]: path.join(directory, 'missing') };

		expect(() => createClient({ url, username: 'flow', password: '', tls: settings })).toThrow(
			expect.objectContaining({ code: 'CHF_TLS_FILE_UNREADABLE' }),
		);
		expect(createChClient).not.toHaveBeenCalled();
	});

	test('reports a certificate and key that cannot be used together', () => {
		createSecureContext.mockImplementation(() => {
			throw new Error('key values mismatch');
		});

		expect(() => createClient({ url, username: 'flow', password: '', tls: tlsSettings })).toThrow(
			expect.objectContaining({ code: 'CHF_TLS_INVALID_CLIENT_CERTIFICATE' }),
		);
		expect(createChClient).not.toHaveBeenCalled();
	});
});
