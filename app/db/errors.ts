const unreachableHost: string = 'The database server could not be reached.';
const unknownHost: string = 'The database server host name could not be resolved.';
const timedOut: string = 'The database server did not respond in time.';
const untrustedCertificate: string = "The database server's TLS certificate is not signed by a trusted authority.";

const descriptionsByCode: Map<string, string> = new Map([
	['UNABLE_TO_VERIFY_LEAF_SIGNATURE', untrustedCertificate],
	['UNABLE_TO_GET_ISSUER_CERT', untrustedCertificate],
	['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', untrustedCertificate],
	['SELF_SIGNED_CERT_IN_CHAIN', untrustedCertificate],
	['DEPTH_ZERO_SELF_SIGNED_CERT', untrustedCertificate],
	['CERT_UNTRUSTED', untrustedCertificate],
	['CERT_HAS_EXPIRED', "The database server's TLS certificate has expired."],
	['CERT_NOT_YET_VALID', "The database server's TLS certificate is not valid yet."],
	['ERR_TLS_CERT_ALTNAME_INVALID', "The database server's TLS certificate does not match its host name."],
	['ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED', 'The database server requires a TLS client certificate.'],
	['ERR_SSL_TLSV1_ALERT_UNKNOWN_CA', 'The database server does not trust the authority of the TLS client certificate.'],
	['ERR_SSL_SSL/TLS_ALERT_CERTIFICATE_EXPIRED', 'The TLS client certificate has expired.'],
	['CHF_TLS_FILE_UNREADABLE', 'The TLS client certificate or key file could not be read.'],
	['CHF_TLS_INVALID_CLIENT_CERTIFICATE', 'The TLS client certificate or key is invalid, or they do not match.'],
	['ECONNREFUSED', 'The database server refused the connection.'],
	['ECONNRESET', 'The database server closed the connection.'],
	['EHOSTUNREACH', unreachableHost],
	['ENETUNREACH', unreachableHost],
	['ENOTFOUND', unknownHost],
	['EAI_AGAIN', unknownHost],
	['ETIMEDOUT', timedOut],
	['497', 'The database user lacks the required permissions.'],
	['516', 'The database server rejected the credentials.'],
]);

export const describeDatabaseError = (error: unknown): string => {
	const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };

	if (message === 'Timeout error.') {
		return timedOut;
	}

	return descriptionsByCode.get(String(code)) ?? 'See the server logs for details.';
};
