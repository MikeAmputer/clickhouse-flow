import https from 'https';
import { getCACertificates } from 'tls';
import { ClickHouseClient, createClient as createChClient } from '@clickhouse/client';
import type { ClickHouseClientConfigOptions, Row } from '@clickhouse/client';
import { loadClientCertificate, type ChTlsSettings } from './clientCertificate';

export { ClickHouseClient };
export type { ChTlsSettings };

export type ChConnectionSettings = {
	url: string;
	username: string;
	password: string;
	tls?: ChTlsSettings;
};

export type ChClientOptions = Partial<Pick<ClickHouseClientConfigOptions, 'request_timeout' | 'clickhouse_settings'>>;

export const createClient = (settings: ChConnectionSettings, options: ChClientOptions = {}): ClickHouseClient => {
	const { url, username, password, tls } = settings;
	const database = 'system';

	if (!tls) {
		return createChClient({ url, database, username, password, ...options });
	}

	const certificate = loadClientCertificate(tls);

	if (password) {
		return createChClient({ url, database, username, password, http_agent: new https.Agent(certificate), ...options });
	}

	return createChClient({
		url,
		database,
		username,
		tls: { ...certificate, ca_cert: Buffer.from(getCACertificates('default').join('\n')) },
		...options,
	});
};

export const executeQuery = async <T>(
	client: ClickHouseClient,
	query: string,
	params?: Record<string, unknown>,
): Promise<T[]> => {
	const resultSet = await client.query({
		query: query,
		format: 'JSONEachRow',
		query_params: params,
	});

	const stream = resultSet.stream();
	const result: T[] = [];

	return new Promise((resolve, reject) => {
		stream.on('data', (data: Row[]) => {
			data.forEach((dataRow: Row) => {
				const parsed = dataRow.json() as T;
				result.push(parsed);
			});
		});

		stream.on('end', () => {
			resolve(result);
		});

		stream.on('error', (error) => {
			reject(error);
		});
	});
};
