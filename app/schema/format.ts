import { format } from 'sql-formatter';

const maxCachedStatements = 5_000;
const cache: Map<string, string> = new Map();

export function formatSql(sql: string): string {
	const cached: string | undefined = cache.get(sql);

	if (cached !== undefined) {
		cache.delete(sql);
		cache.set(sql, cached);

		return cached;
	}

	const formatted: string = formatUncached(sql);

	if (cache.size >= maxCachedStatements) {
		cache.delete(cache.keys().next().value as string);
	}

	cache.set(sql, formatted);

	return formatted;
}

function formatUncached(sql: string): string {
	try {
		return format(sql, { language: 'clickhouse', expressionWidth: 40 });
	} catch (error) {
		console.warn('Failed to format a statement, using it as is:', error);

		return sql;
	}
}
