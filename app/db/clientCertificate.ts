import fs from 'fs';
import { createSecureContext } from 'tls';

export type ChTlsSettings = {
	certPath: string;
	keyPath: string;
};

export type ClientCertificate = {
	cert: Buffer;
	key: Buffer;
};

export type ClientCertificateErrorCode = 'CHF_TLS_FILE_UNREADABLE' | 'CHF_TLS_INVALID_CLIENT_CERTIFICATE';

export class ClientCertificateError extends Error {
	readonly code: ClientCertificateErrorCode;

	constructor(code: ClientCertificateErrorCode, message: string, cause: unknown) {
		super(message, { cause });
		this.code = code;
	}
}

const readTlsFile = (path: string): Buffer => {
	try {
		return fs.readFileSync(path);
	} catch (error) {
		throw new ClientCertificateError('CHF_TLS_FILE_UNREADABLE', `Could not read TLS file ${path}`, error);
	}
};

export const loadClientCertificate = ({ certPath, keyPath }: ChTlsSettings): ClientCertificate => {
	const cert = readTlsFile(certPath);
	const key = readTlsFile(keyPath);

	try {
		createSecureContext({ cert, key });
	} catch (error) {
		throw new ClientCertificateError(
			'CHF_TLS_INVALID_CLIENT_CERTIFICATE',
			`Invalid TLS client certificate ${certPath} or key ${keyPath}`,
			error,
		);
	}

	return { cert, key };
};
