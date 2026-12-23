import { ClickHouseClient, executeQuery } from '.';

export type ChRefreshStats = {
	status: string;
	lastSuccess: string | null;
	durationMs: number | null;
	nextRefresh: string | null;
	rowsRead: number | null;
	rowsWritten: number | null;
	retries: number | null;
	exception: string | null;
};

export type ChTableStats = {
	rows: number | null;
	bytesOnDisk: number | null;
	uncompressedBytes: number | null;
	activeParts: number | null;
	partitions: number | null;
	lastModified: string | null;
	refresh: ChRefreshStats | null;
};

export type AllTableStats = {
	tables: Map<string, ChTableStats>;
	refreshAvailable: boolean;
};

type ChRefreshStatsRow = {
	fullName: string;
	status: string;
	lastSuccess: string | null;
	durationMs: string | null;
	nextRefresh: string | null;
	rowsRead: string | null;
	rowsWritten: string | null;
	retries: string | null;
	exception: string | null;
};

type ChTableStatsRow = {
	fullName: string;
	engine: string;
	totalRows: string | null;
	totalBytes: string | null;
	activeParts: string | null;
	partitions: string | null;
	compressedBytes: string | null;
	uncompressedBytes: string | null;
	lastModified: string | null;
};

export const loadTableStats = async (
	client: ClickHouseClient,
	databases: string[],
	fullName: string,
	onRefreshError?: (error: unknown) => void,
): Promise<ChTableStats | null> => {
	const params = { databases: databases, fullName: fullName };

	const [row] = await executeQuery<ChTableStatsRow>(client, getTableStatsSql, params);

	if (!row) {
		return null;
	}

	let refresh: ChRefreshStats | null = null;

	if (row.engine === 'MaterializedView') {
		try {
			refresh = await loadRefreshStats(client, databases, fullName);
		} catch (error) {
			if (!onRefreshError) {
				throw error;
			}

			onRefreshError(error);
		}
	}

	return toTableStats(row, refresh);
};

export const loadAllTableStats = async (client: ClickHouseClient, databases: string[]): Promise<AllTableStats> => {
	const params = { databases: databases };

	const rows: ChTableStatsRow[] = await executeQuery<ChTableStatsRow>(client, getAllTableStatsSql, params);
	let refreshRows: ChRefreshStatsRow[] = [];
	let refreshAvailable = true;

	if (rows.some((row) => row.engine === 'MaterializedView')) {
		try {
			refreshRows = await executeQuery<ChRefreshStatsRow>(client, getAllRefreshStatsSql, params);
		} catch (error) {
			console.error('Failed to read system.view_refreshes:', error);
			refreshAvailable = false;
		}
	}

	const refreshes: Map<string, ChRefreshStats> = new Map(refreshRows.map((row) => [row.fullName, toRefreshStats(row)]));

	return {
		tables: new Map(rows.map((row) => [row.fullName, toTableStats(row, refreshes.get(row.fullName) ?? null)])),
		refreshAvailable,
	};
};

export const loadServerTime = async (client: ClickHouseClient): Promise<string | null> => {
	const [row] = await executeQuery<{ now: string }>(client, getServerTimeSql);

	return row?.now ?? null;
};

export const loadErrorName = async (client: ClickHouseClient, code: number): Promise<string | null> => {
	const [row] = await executeQuery<{ name: string }>(client, getErrorNameSql, { code: code });

	return row?.name || null;
};

const loadRefreshStats = async (
	client: ClickHouseClient,
	databases: string[],
	fullName: string,
): Promise<ChRefreshStats | null> => {
	const params = { databases: databases, fullName: fullName };

	const [row] = await executeQuery<ChRefreshStatsRow>(client, getRefreshStatsSql, params);

	return row ? toRefreshStats(row) : null;
};

const toTableStats = (row: ChTableStatsRow, refresh: ChRefreshStats | null): ChTableStats => ({
	rows: toNumber(row.totalRows),
	bytesOnDisk: toNumber(row.compressedBytes ?? row.totalBytes),
	uncompressedBytes: toNumber(row.uncompressedBytes),
	activeParts: toNumber(row.activeParts),
	partitions: toNumber(row.partitions),
	lastModified: row.lastModified,
	refresh,
});

const toRefreshStats = (row: ChRefreshStatsRow): ChRefreshStats => ({
	status: row.status,
	lastSuccess: row.lastSuccess,
	durationMs: toNumber(row.durationMs),
	nextRefresh: row.nextRefresh,
	rowsRead: toNumber(row.rowsRead),
	rowsWritten: toNumber(row.rowsWritten),
	retries: toNumber(row.retries),
	exception: row.exception ? row.exception : null,
});

const toNumber = (value: string | number | null): number | null => {
	if (value == null) {
		return null;
	}

	const parsed: number = Number(value);

	return Number.isFinite(parsed) ? parsed : null;
};

const getServerTimeSql: string = `
select toString(now(), 'UTC') as now
`;

const getErrorNameSql: string = `
select errorCodeToName({code: Int32}) as name
`;

const refreshStatsSql = (filter: string): string => `
select
    concat(database, '.', view) as fullName,
    status as status,
    toString(last_success_time, 'UTC') as lastSuccess,
    last_success_duration_ms as durationMs,
    toString(next_refresh_time, 'UTC') as nextRefresh,
    read_rows as rowsRead,
    written_rows as rowsWritten,
    retry as retries,
    exception as exception
from system.view_refreshes
where database in {databases: Array(String)}${filter}
`;

const tableStatsSql = (filter: string): string => `
select
    concat(t.database, '.', t.name) as fullName,
    t.engine as engine,
    if(t.has_own_data = 1, t.total_rows, null) as totalRows,
    if(t.has_own_data = 1, t.total_bytes, null) as totalBytes,
    p.activeParts as activeParts,
    p.partitions as partitions,
    p.compressedBytes as compressedBytes,
    p.uncompressedBytes as uncompressedBytes,
    p.lastModified as lastModified
from system.tables as t
left join (
    select
        database,
        table,
        toNullable(count()) as activeParts,
        toNullable(uniqExact(partition)) as partitions,
        toNullable(sum(data_compressed_bytes)) as compressedBytes,
        toNullable(sum(data_uncompressed_bytes)) as uncompressedBytes,
        toNullable(toString(max(modification_time), 'UTC')) as lastModified
    from system.parts
    where active and database in {databases: Array(String)}
    group by database, table
) as p on t.database = p.database and t.name = p.table
where t.database in {databases: Array(String)}${filter}
`;

const getRefreshStatsSql: string = refreshStatsSql(" and concat(database, '.', view) = {fullName: String}");

const getAllRefreshStatsSql: string = refreshStatsSql('');

const getTableStatsSql: string = tableStatsSql(" and concat(t.database, '.', t.name) = {fullName: String}");

const getAllTableStatsSql: string = tableStatsSql('');
