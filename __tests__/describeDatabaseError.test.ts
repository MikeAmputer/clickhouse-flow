import { describeDatabaseError } from '../app/db/errors';

describe('describeDatabaseError', () => {
	test('reads the code of an aggregate connection error', () => {
		const error: Error = Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' });

		expect(describeDatabaseError(error)).toBe('The database server refused the connection.');
	});

	test.each([
		['UNABLE_TO_VERIFY_LEAF_SIGNATURE', "The database server's TLS certificate is not signed by a trusted authority."],
		['UNABLE_TO_GET_ISSUER_CERT', "The database server's TLS certificate is not signed by a trusted authority."],
		[
			'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
			"The database server's TLS certificate is not signed by a trusted authority.",
		],
		['SELF_SIGNED_CERT_IN_CHAIN', "The database server's TLS certificate is not signed by a trusted authority."],
		['DEPTH_ZERO_SELF_SIGNED_CERT', "The database server's TLS certificate is not signed by a trusted authority."],
		['CERT_UNTRUSTED', "The database server's TLS certificate is not signed by a trusted authority."],
		['CERT_HAS_EXPIRED', "The database server's TLS certificate has expired."],
		['CERT_NOT_YET_VALID', "The database server's TLS certificate is not valid yet."],
		['ERR_TLS_CERT_ALTNAME_INVALID', "The database server's TLS certificate does not match its host name."],
		['ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED', 'The database server requires a TLS client certificate.'],
		[
			'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA',
			'The database server does not trust the authority of the TLS client certificate.',
		],
		['ERR_SSL_SSL/TLS_ALERT_CERTIFICATE_EXPIRED', 'The TLS client certificate has expired.'],
		['CHF_TLS_FILE_UNREADABLE', 'The TLS client certificate or key file could not be read.'],
		['CHF_TLS_INVALID_CLIENT_CERTIFICATE', 'The TLS client certificate or key is invalid, or they do not match.'],
	])('describes the TLS error %s', (code, description) => {
		const error: Error = Object.assign(new Error('secret-host'), { code });

		expect(describeDatabaseError(error)).toBe(description);
	});

	test.each([null, undefined, 'a string', {}])('falls back to a generic description for %p', (error) => {
		expect(describeDatabaseError(error)).toBe('See the server logs for details.');
	});
});
