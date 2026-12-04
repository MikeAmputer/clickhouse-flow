import { describeDatabaseError } from '../app/db/errors';

describe('describeDatabaseError', () => {
	test('reads the code of an aggregate connection error', () => {
		const error: Error = Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' });

		expect(describeDatabaseError(error)).toBe('The database server refused the connection.');
	});

	test.each([null, undefined, 'a string', {}])('falls back to a generic description for %p', (error) => {
		expect(describeDatabaseError(error)).toBe('See the server logs for details.');
	});
});
