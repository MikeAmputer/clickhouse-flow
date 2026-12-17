/**
 * The `exception` column of system.view_refreshes holds a ClickHouse error:
 *
 *   Code: <number>. DB::Exception: <message>. (<ERROR_NAME>) ...
 *
 * <message> can quote values read from tables, and can imitate anything that follows it, so only <number> is read
 * from the text. <ERROR_NAME> is looked up in ClickHouse by that number.
 */
import type { ClickHouseClient } from '@/app/db';
import { loadErrorName, type ChRefreshStats, type ChTableStats } from '@/app/db/stats';

export type RefreshError = {
	code: number | null;
	name: string | null;
};

export type DescribedRefresh = Omit<ChRefreshStats, 'exception'> & {
	error: RefreshError | null;
};

export type DescribedStats = Omit<ChTableStats, 'refresh'> & {
	refresh?: DescribedRefresh;
};

function parseErrorCode(exception: string): number | null {
	const digits: string | undefined = exception.match(/^Code:\s*(\d{1,9})\b/)?.[1];

	return digits === undefined ? null : Number(digits);
}

export async function describeRefreshError(
	client: ClickHouseClient,
	exception: string | null,
): Promise<RefreshError | null> {
	if (!exception) {
		return null;
	}

	const code: number | null = parseErrorCode(exception);

	if (code === null) {
		return { code, name: null };
	}

	try {
		return { code, name: await loadErrorName(client, code) };
	} catch (error) {
		console.error(`MCP: failed to look up the name of error ${code}:`, error);

		return { code, name: null };
	}
}

export async function describeStats(
	client: ClickHouseClient,
	{ refresh, ...stats }: ChTableStats,
): Promise<DescribedStats> {
	if (!refresh) {
		return stats;
	}

	const { exception, ...state } = refresh;

	return { ...stats, refresh: { ...state, error: await describeRefreshError(client, exception) } };
}
