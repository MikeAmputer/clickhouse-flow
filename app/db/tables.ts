import { composeSandboxFilter } from './sandboxFilter';
import { sandboxPrefix } from '@/app/sandbox/names';
import { withPlainEngineName, type Projection } from '@/app/schema/definition';
import { ClickHouseClient, executeQuery } from '.';

export type ChTable = {
	database: string;
	name: string;
	uuid: string;
	engine: string;
	engineFull: string;
	createCommand: string;
	asSelect: string | null;
	hasOwnData: boolean;
	hasStats: boolean;
	partitionKey: string;
	sortingKey: string;
	primaryKey: string;
	samplingKey: string;
	projections?: Projection[];
};

export const getTables = async (client: ClickHouseClient, databases: string[]): Promise<ChTable[]> => {
	const params = { databases: databases, sandboxPrefix };

	const tables = await executeQuery<ChTable>(client, getTablesSql, params);

	return tables.map((table) => ({
		...table,
		engineFull: withPlainEngineName(table.engineFull),
		asSelect: table.asSelect || null,
	}));
};

const getTablesSql = `
select
    database,
    name,
    toString(uuid) as uuid,
    engine,
    engine_full as engineFull,
    create_table_query as createCommand,
    as_select as asSelect,
    has_own_data as hasOwnData,
    (has_own_data = 1 and total_rows is not null) as hasStats,
    partition_key as partitionKey,
    sorting_key as sortingKey,
    primary_key as primaryKey,
    sampling_key as samplingKey
from system.tables
where database in {databases: Array(String)} and not is_temporary and ${composeSandboxFilter('name')}
`;
