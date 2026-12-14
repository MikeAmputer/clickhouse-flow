'use server';

import {
	getConfig,
	getDatabaseConfigs,
	DatabaseConfig,
	ExportConfig,
	CanvasConfig,
	MaterializedViewsConfig,
	JoinEdgeStyle,
	DistributedEdgeStyle,
	EngineArgumentsStyle,
} from '@/app/config';

import { createClient } from '@/app/db';
import { describeDatabaseError } from '@/app/db/errors';
import { ChTable, getTables } from '@/app/db/tables';
import { ChColumn, getColumns } from '@/app/db/columns';

export async function getAvailableDatabases(): Promise<string[]> {
	return getConfig().databaseConfigs.map((c) => c.name);
}

export interface DatabaseInfo {
	tables: ChTable[];
	columns: ChColumn[];
	presentationDatabase?: string;
	respectJoins: boolean;
	joinEdgeStyle: JoinEdgeStyle;
	distributedEdgeStyle: DistributedEdgeStyle;
	engineArgumentsStyle: EngineArgumentsStyle;
}

export type DatabaseInfoResult = { ok: true; info: DatabaseInfo } | { ok: false; error: string };

export async function getDatabaseInfo(configName: string): Promise<DatabaseInfoResult> {
	try {
		return { ok: true, info: await loadDatabaseInfo(configName) };
	} catch (error) {
		console.error(`Failed to load database "${configName}":`, error);

		return { ok: false, error: describeDatabaseError(error) };
	}
}

async function loadDatabaseInfo(configName: string): Promise<DatabaseInfo> {
	const databaseConfig = getDatabaseConfigs().get(configName) as DatabaseConfig;
	const settings = databaseConfig.connectionSettings;
	const databases = databaseConfig.targetDatabases;

	const client = createClient(settings);

	try {
		const tables = await getTables(client, databases);
		const columns = await getColumns(client, databases);

		return {
			tables,
			columns,
			presentationDatabase: databaseConfig.presentationDatabase,
			respectJoins: databaseConfig.respectJoins,
			joinEdgeStyle: databaseConfig.joinEdgeStyle,
			distributedEdgeStyle: databaseConfig.distributedEdgeStyle,
			engineArgumentsStyle: databaseConfig.engineArgumentsStyle,
		};
	} finally {
		await client.close();
	}
}

export interface AppSettings {
	exportConfig: ExportConfig;
	canvasConfig: CanvasConfig;
	materializedViewsConfig: MaterializedViewsConfig;
}

export async function getAppSettings(): Promise<AppSettings> {
	const config = getConfig();
	return {
		exportConfig: config.exportConfig,
		canvasConfig: config.canvasConfig,
		materializedViewsConfig: config.materializedViewsConfig,
	};
}
