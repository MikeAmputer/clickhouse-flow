import { ClickHouseClient, executeQuery } from '.';

type ChClusterRow = {
	cluster: string;
};

export const loadRemoteClusters = async (client: ClickHouseClient): Promise<Set<string>> => {
	const rows: ChClusterRow[] = await executeQuery<ChClusterRow>(client, getRemoteClustersSql);

	return new Set(rows.map((row) => row.cluster));
};

const getRemoteClustersSql: string = `
select cluster
from system.clusters
group by cluster
having max(is_local) = 0
`;
