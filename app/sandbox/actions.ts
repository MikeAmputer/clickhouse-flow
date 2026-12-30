'use server';

import { getConfig, getDatabaseConfigs, type DatabaseConfig, type SandboxConfig } from '@/app/config';
import { createClient, executeQuery, type ClickHouseClient } from '@/app/db';
import { getColumns } from '@/app/db/columns';
import { getTables } from '@/app/db/tables';
import { SchemaModel } from '@/app/schema/SchemaModel';
import type { QualifiedName } from './rewrite';
import { isSandboxId } from './names';
import { planSandbox } from './plan';
import { canCopyRows, findSandboxObject, selectSandboxObjects, type SandboxSelection } from './selection';
import {
	describeSandboxError,
	SandboxGoneError,
	SandboxSession,
	type OpenedSandbox,
	type SandboxInputRow,
	type SandboxInsertOutcome,
	type SandboxTableData,
} from './session';
import { sweepSandboxes } from './sweeper';

export type SandboxFailure = { ok: false; error: string; gone: boolean };

export type SandboxResult = { ok: true } | SandboxFailure;

export type ChangeSandboxResult = { ok: true; reloadFailures: string[] } | SandboxFailure;

export type OpenSandboxResult = { ok: true; sandbox: OpenedSandbox } | SandboxFailure;

export type InsertSandboxResult = ({ ok: true } & SandboxInsertOutcome) | SandboxFailure;

export type CopySandboxResult = { ok: true; problems: string[] } | SandboxFailure;

export type CopyTextResult = ({ ok: true } & SerializedRows) | SandboxFailure;

export type SerializedRows = {
	rows: string;
};

export type SerializedValues = {
	values: string;
};

export type JoinedRowIds = {
	rowIds: string;
};

export type ReadSandboxResult = { ok: true; data: SandboxTableData } | SandboxFailure;

type SandboxOutcome<T> = { ok: true; value: T } | SandboxFailure;

const engineSql =
	'SELECT any(engine) AS engine FROM system.tables WHERE database = {database: String} AND name = {table: String}';

export async function openSandbox(configName: string, table: string): Promise<OpenSandboxResult> {
	const outcome = await runInSandbox(`open a sandbox for "${table}"`, async (session, config) => {
		sweepSandboxes(config).catch((error: unknown) => {
			console.error('Failed to remove expired sandboxes:', error);
		});

		const model: SchemaModel = await loadModel(findDatabaseConfig(configName));
		const selection: SandboxSelection = selectSandboxObjects(model);
		const lineage: readonly string[] | undefined = selection.lineages.get(table);

		if (!lineage || findSandboxObject(selection, table) === null) {
			throw new Error(`${table} cannot be opened in a sandbox.`);
		}

		return session.open((target) => planSandbox(model, selection, lineage, target));
	});

	return outcome.ok ? { ok: true, sandbox: outcome.value } : outcome;
}

export async function closeSandbox(id: string): Promise<SandboxResult> {
	return toResult(
		await runInSandbox(`close the sandbox "${id}"`, async (session) => {
			if (isSandboxId(id)) {
				await session.drop(id);
			}
		}),
	);
}

export async function readSandboxTable(
	id: string,
	table: string,
	merged: boolean,
	parameters: SerializedValues | null = null,
): Promise<ReadSandboxResult> {
	const outcome = await runInSandbox(`read "${table}" in the sandbox "${id}"`, (session) =>
		session.read(id, table, merged, readValues(parameters)),
	);

	return outcome.ok ? { ok: true, data: outcome.value } : outcome;
}

export async function insertSandboxRows(
	id: string,
	table: string,
	{ rows }: SerializedRows,
): Promise<InsertSandboxResult> {
	const outcome = await runInSandbox(`insert into "${table}" in the sandbox "${id}"`, (session) =>
		session.insert(id, table, JSON.parse(rows) as SandboxInputRow[]),
	);

	return outcome.ok ? { ok: true, ...outcome.value } : outcome;
}

export async function copySandboxText(
	id: string,
	table: string,
	selected: JoinedRowIds | null,
	parameters: SerializedValues | null = null,
): Promise<CopyTextResult> {
	const outcome = await runInSandbox(`copy the rows of "${table}" in the sandbox "${id}"`, (session) =>
		session.copyText(id, table, selected && selected.rowIds.split(','), readValues(parameters)),
	);

	return outcome.ok ? { ok: true, rows: outcome.value } : outcome;
}

export async function pasteSandboxRows(
	id: string,
	table: string,
	{ rows }: SerializedRows,
): Promise<InsertSandboxResult> {
	const outcome = await runInSandbox(`paste into "${table}" in the sandbox "${id}"`, (session) =>
		session.pasteText(id, table, rows),
	);

	return outcome.ok ? { ok: true, ...outcome.value } : outcome;
}

export async function copySandboxRows(
	configName: string,
	id: string,
	table: string,
	limit: number,
): Promise<CopySandboxResult> {
	const outcome = await runInSandbox(
		`copy rows of "${table}" into the sandbox "${id}"`,
		async (session, { allowRealData, maxRows, requestTimeoutSeconds }) => {
			if (!allowRealData) {
				throw new Error('Copying real rows is turned off in the ch-flow config.');
			}

			const { connectionSettings, targetDatabases } = findDatabaseConfig(configName);

			if (!(Number.isInteger(limit) && limit > 0 && limit <= maxRows)) {
				throw new Error(`The number of rows must be a whole number from 1 to ${maxRows.toLocaleString('en-US')}.`);
			}

			const client = createClient(connectionSettings, { request_timeout: requestTimeoutSeconds * 1000 });

			try {
				return await copyRows(session, id, { client, table, targetDatabases, limit });
			} finally {
				await client.close();
			}
		},
	);

	return outcome.ok ? { ok: true, problems: outcome.value } : outcome;
}

export async function deleteSandboxRows(
	id: string,
	table: string,
	{ rowIds }: JoinedRowIds,
): Promise<ChangeSandboxResult> {
	return toChangeResult(
		await runInSandbox(`delete from "${table}" in the sandbox "${id}"`, (session) =>
			session.deleteRows(id, table, rowIds.split(',')),
		),
	);
}

export async function clearSandboxTables(id: string, tables: string[]): Promise<ChangeSandboxResult> {
	return toChangeResult(
		await runInSandbox(`clear tables in the sandbox "${id}"`, (session) => session.clear(id, tables)),
	);
}

export async function refreshSandboxView(id: string, view: string): Promise<ChangeSandboxResult> {
	return toChangeResult(
		await runInSandbox(`refresh "${view}" in the sandbox "${id}"`, (session) => session.refresh(id, view)),
	);
}

function readValues(parameters: SerializedValues | null): SandboxInputRow {
	return parameters ? (JSON.parse(parameters.values) as SandboxInputRow) : {};
}

type CopyRequest = {
	client: ClickHouseClient;
	table: string;
	targetDatabases: readonly string[];
	limit: number;
};

async function copyRows(session: SandboxSession, id: string, request: CopyRequest): Promise<string[]> {
	const { client, table, targetDatabases, limit } = request;
	const database: string | undefined = targetDatabases.find((name) => table.startsWith(`${name}.`));

	try {
		if (database === undefined) {
			throw new Error('It is not one of the tables shown here.');
		}

		const source: QualifiedName = { database, table: table.slice(database.length + 1) };
		const [{ engine }] = await executeQuery<{ engine: string }>(client, engineSql, source);

		if (!canCopyRows(engine)) {
			throw new Error(`Reading a ${engine} table would consume its messages.`);
		}

		const { viewFailure, reloadFailures } = await session.copyRows(id, table, { client, table: source, engine, limit });
		const problems: string[] = viewFailure
			? [`${table} has the copied rows, but no view processed them. ${viewFailure}`]
			: [];

		return [...problems, ...reloadFailures];
	} catch (error) {
		if (error instanceof SandboxGoneError) {
			throw error;
		}

		console.error(`Failed to copy rows of "${table}" into the sandbox "${id}":`, error);

		return [`${table} was not copied. ${describeSandboxError(error, session.innerTables)}`];
	}
}

function findDatabaseConfig(configName: string): DatabaseConfig {
	const databaseConfig: DatabaseConfig | undefined = getDatabaseConfigs().get(configName);

	if (!databaseConfig) {
		throw new Error('The database configuration was not found.');
	}

	return databaseConfig;
}

async function loadModel(databaseConfig: DatabaseConfig): Promise<SchemaModel> {
	const client = createClient(databaseConfig.connectionSettings);

	try {
		const [tables, columns] = await Promise.all([
			getTables(client, databaseConfig.targetDatabases),
			getColumns(client, databaseConfig.targetDatabases),
		]);

		return new SchemaModel(tables, columns, true);
	} finally {
		await client.close();
	}
}

async function runInSandbox<T>(
	description: string,
	run: (session: SandboxSession, config: SandboxConfig) => Promise<T>,
): Promise<SandboxOutcome<T>> {
	const { sandboxConfig } = getConfig();

	if (!sandboxConfig.enabled) {
		return { ok: false, error: 'The sandbox is not enabled.', gone: false };
	}

	let session: SandboxSession | undefined;

	try {
		session = new SandboxSession(sandboxConfig);

		try {
			return { ok: true, value: await run(session, sandboxConfig) };
		} finally {
			await session.close();
		}
	} catch (error) {
		const gone: boolean = error instanceof SandboxGoneError;

		if (!gone) {
			console.error(`Failed to ${description}:`, error);
		}

		return { ok: false, error: describeSandboxError(error, session?.innerTables), gone };
	}
}

function toResult(outcome: SandboxOutcome<void>): SandboxResult {
	return outcome.ok ? { ok: true } : outcome;
}

function toChangeResult(outcome: SandboxOutcome<string[]>): ChangeSandboxResult {
	return outcome.ok ? { ok: true, reloadFailures: outcome.value } : outcome;
}
