const unreachableHost: string = 'The database server could not be reached.';
const unknownHost: string = 'The database server host name could not be resolved.';
const timedOut: string = 'The database server did not respond in time.';

const descriptionsByCode: Map<string, string> = new Map([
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
