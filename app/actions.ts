'use server';

import {
	getConfig,
	getDatabaseConfigs,
	DatabaseConfig,
	ExportConfig,
	CanvasConfig,
	ColumnLineageConfig,
	MaterializedViewStyle,
	StylingConfig,
} from '@/app/config';

import { createClient } from '@/app/db';
import { describeDatabaseError } from '@/app/db/errors';
import { ChTable, getTables } from '@/app/db/tables';
import { ChColumn, getColumns } from '@/app/db/columns';
import { TableStats, loadTableStats } from '@/app/db/stats';
import { formatSql } from '@/app/schema/format';
import { readDefinition, type ObjectDefinition, type Projection } from '@/app/schema/definition';
import { warnAboutPartlyRead } from '@/app/schema/partlyRead';

export async function getAvailableDatabases(): Promise<string[]> {
	return getConfig().databaseConfigs.map((c) => c.name);
}

export interface DatabaseInfo {
	tables: ChTable[];
	columns: ChColumn[];
	presentationDatabase?: string;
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
		const [tables, columns] = await Promise.all([getTables(client, databases), getColumns(client, databases)]);
		const { materializedViewStyle } = getConfig().stylingConfig;
		const definitions: ObjectDefinition[] = tables.map(readDefinition);

		warnAboutPartlyRead(
			configName,
			tables.map(({ database, name }, index) => ({ fullName: `${database}.${name}`, definition: definitions[index] })),
		);

		return {
			tables: tables.map((table, index) =>
				formatDisplayedQuery(withProjections(table, definitions[index]), materializedViewStyle),
			),
			columns,
			presentationDatabase: databaseConfig.presentationDatabase,
		};
	} finally {
		await client.close();
	}
}

function withProjections(table: ChTable, definition: ObjectDefinition): ChTable {
	const projections: Projection[] = definition.projections.map((projection) => ({
		...projection,
		query: formatSql(projection.query),
	}));

	return projections.length > 0 ? { ...table, projections } : table;
}

function formatDisplayedQuery(table: ChTable, style: MaterializedViewStyle): ChTable {
	if (table.engine !== 'MaterializedView') {
		return table;
	}

	switch (style) {
		case 'AS_SELECT':
			return { ...table, asSelect: table.asSelect && formatSql(table.asSelect) };
		case 'CREATE_COMMAND':
			return { ...table, createCommand: formatSql(table.createCommand) };
		default:
			return table;
	}
}

export type ComparisonSideInfo = {
	databases: string[];
	info: DatabaseInfo;
};

export type ComparisonInfoResult =
	{ ok: true; base: ComparisonSideInfo; target: ComparisonSideInfo } | { ok: false; error: string };

type ComparisonSideResult = { ok: true; side: ComparisonSideInfo } | { ok: false; error: string };

export async function getComparisonInfo(baseName: string, targetName: string): Promise<ComparisonInfoResult> {
	const [base, target] = await Promise.all([loadComparisonSide(baseName), loadComparisonSide(targetName)]);

	if (!base.ok) {
		return base;
	}

	if (!target.ok) {
		return target;
	}

	return { ok: true, base: base.side, target: target.side };
}

async function loadComparisonSide(configName: string): Promise<ComparisonSideResult> {
	try {
		const databaseConfig = getDatabaseConfigs().get(configName);

		if (!databaseConfig) {
			return { ok: false, error: `The database configuration "${configName}" was not found.` };
		}

		return {
			ok: true,
			side: { databases: databaseConfig.targetDatabases, info: await loadDatabaseInfo(configName) },
		};
	} catch (error) {
		console.error(`Failed to load database "${configName}" for comparison:`, error);

		return { ok: false, error: `Could not load "${configName}". ${describeDatabaseError(error)}` };
	}
}

export type TableStatsResult = { ok: true; stats: TableStats | null } | { ok: false; error: string };

export async function getTableStats(configName: string, fullName: string): Promise<TableStatsResult> {
	try {
		const databaseConfig = getDatabaseConfigs().get(configName);

		if (!databaseConfig) {
			return { ok: false, error: 'The database configuration was not found.' };
		}

		const client = createClient(databaseConfig.connectionSettings);

		try {
			return { ok: true, stats: await loadTableStats(client, databaseConfig.targetDatabases, fullName) };
		} finally {
			await client.close();
		}
	} catch (error) {
		console.error(`Failed to load stats of "${fullName}" in "${configName}":`, error);

		return { ok: false, error: describeDatabaseError(error) };
	}
}

export interface AppSettings {
	exportConfig: ExportConfig;
	canvasConfig: CanvasConfig;
	stylingConfig: StylingConfig;
	columnLineageConfig: ColumnLineageConfig;
	sandboxEnabled: boolean;
	sandboxAllowsRealData: boolean;
	sandboxMaxRows: number;
}

export async function getAppSettings(): Promise<AppSettings> {
	const config = getConfig();
	return {
		exportConfig: config.exportConfig,
		canvasConfig: config.canvasConfig,
		stylingConfig: config.stylingConfig,
		columnLineageConfig: config.columnLineageConfig,
		sandboxEnabled: config.sandboxConfig.enabled,
		sandboxAllowsRealData: config.sandboxConfig.allowRealData,
		sandboxMaxRows: config.sandboxConfig.maxRows,
	};
}
