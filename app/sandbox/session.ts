import { randomBytes } from 'crypto';
import { Readable } from 'stream';
import { createClient, executeQuery, type ClickHouseClient } from '@/app/db';
import { describeDatabaseError } from '@/app/db/errors';
import type { SandboxConfig } from '@/app/config';
import { readDefinition, readEngineSettings, type ViewParameter } from '@/app/schema/definition';
import type { NameUse } from '@/app/schema/names';
import { findLookups, findReads } from '@/app/schema/references';
import { fillInnerTablePattern, listInnerTablePatterns, listPossiblePatterns } from '@/app/schema/innerTables';
import { quoteIdentifier, quoteString } from '@/app/schema/parser';
import type { CustomFunction } from './functions';
import { quoteTable, type QualifiedName } from './rewrite';
import { composeTransferText, splitTransferText, transferFormat, type TransferLines } from './transfer';
import { parseCellValue } from './cellValues';
import { parseType, type ParsedType } from './columnTypes';
import {
	composeSandboxId,
	composeSandboxName,
	isSandboxId,
	parseSandboxName,
	restoreOriginalNames,
	widenGrantTargets,
	sandboxCreatedAt,
	sandboxNamePrefix,
	sandboxPrefix,
	type SandboxKind,
	type SandboxName,
} from './names';
import {
	findLoopingViews,
	type SandboxPlan,
	type SandboxStep,
	type SandboxTarget,
	type TriggerLink,
	type WriteLink,
} from './plan';
import { composeViewCall, listMissingValues, type ViewCall } from './viewParameters';
import { shardNumberColumn } from './virtualColumns';

export type SandboxObject = {
	name: string;
	problem: string | null;
	warning: string | null;
	note: string | null;
	isLooping: boolean;
	engine: string | null;
};

export type OpenedSandbox = {
	id: string;
	objects: SandboxObject[];
};

export type SandboxColumn = {
	name: string;
	type: string;
	kind: string;
	editable: boolean;
};

export type SandboxCell = string | null;

export type SandboxTableData = {
	columns: SandboxColumn[];
	rows: SandboxCell[][];
	rowIds: string[] | null;
	canInsert: boolean;
	canMerge: boolean;
	hasMore: boolean;
	hint: string | null;
};

export type SandboxInputRow = Record<string, SandboxCell>;

export type SandboxInsertOutcome = {
	viewFailure: string | null;
	reloadFailures: string[];
};

export type SandboxCopySource = {
	client: ClickHouseClient;
	table: QualifiedName;
	engine: string;
	limit: number;
};

export class SandboxGoneError extends Error {
	constructor() {
		super('This sandbox no longer exists.');
	}
}

type ClickHouseSettings = NonNullable<Parameters<ClickHouseClient['command']>[0]['clickhouse_settings']>;

type StoredTable = {
	table: string;
	uuid: string;
	engine: string;
	engineFull: string;
	comment: string;
};

type StoredObject = SandboxName &
	StoredTable & {
		createdBy: string | null;
	};

type StoredColumn = {
	name: string;
	type: string;
	defaultKind: string;
};

type ReadSource = {
	from: string;
	params: ViewCall['params'];
	columns: StoredColumn[];
	problem: string | null;
};

type ServerFacts = {
	now: number;
	databases: number | string;
	rowIdSettings: number | string;
	projectionModeSettings: number | string;
	reservedNameSettings: number | string;
	timeSeriesSetting: string;
	timeSeriesSettings: number | string;
};

type DictionaryRow = {
	name: string;
	createCommand: string;
	dependencies: string[];
};

type TriggerRow = {
	database: string;
	name: string;
	views: string[];
};

const maxProgressInterval: number = 110 * 1000;
const nullText = 'ᴺᵁᴸᴸ';
const nullWordRegex = /^(?:null|ᴺᵁᴸᴸ)$/i;
const escapes: Readonly<Record<string, string>> = { '\\': '\\\\', '\t': '\\t', '\n': '\\n', '\r': '\\r' };
const verbatimTypeRegex = /^(?:Array|Map|Tuple|QBit)$/;
const untypedRegex = /^(?:Variant|Dynamic)$/;
const rowIdRegex = /^([\w-]+)\/(\d+)\/(\d+)$/;
const mergingEngineRegex = /(?:Replacing|Summing|Aggregating|Collapsing|Graphite|Coalescing)MergeTree$/;

const enginesWithoutStoredRows: ReadonlySet<string> = new Set(['Null', 'Dictionary', 'Buffer']);

const unreadableHints: ReadonlyMap<string, string> = new Map([
	['Null', 'A Null table keeps no rows. Select a view that reads it to see what it received.'],
	['Set', 'ClickHouse cannot read rows back from a Set table.'],
]);

const innerTablePrefix = '.inner';

const missingValuesHint = 'Enter a value for every parameter to see the rows of this view.';
const unknownParametersHint =
	'ClickHouse does not list the columns of this view and does not tell its parameters, so its rows cannot be shown.';

const createSettings: ClickHouseSettings = { flatten_nested: 0 };
const dropSettings: ClickHouseSettings = { check_table_dependencies: 0 };
const insertSettings: ClickHouseSettings = {
	async_insert: 0,
	date_time_input_format: 'best_effort',
	input_format_null_as_default: 0,
};

const computedKinds: ReadonlySet<string> = new Set(['MATERIALIZED', 'ALIAS', 'EPHEMERAL']);
const copyTextSettings: ClickHouseSettings = {
	date_time_output_format: 'simple',
	output_format_json_map_as_array_of_tuples: 0,
	output_format_json_named_tuples_as_objects: 1,
	output_format_json_quote_64bit_integers: 0,
	output_format_json_quote_denormals: 1,
};

export class SandboxSession {
	public readonly innerTables: Map<string, string> = new Map();
	private readonly client: ClickHouseClient;

	constructor(private readonly config: SandboxConfig) {
		const requestTimeout: number = config.requestTimeoutSeconds * 1000;

		this.client = createClient(config.connectionSettings, {
			request_timeout: requestTimeout,
			clickhouse_settings: this.withConfigured({
				send_progress_in_http_headers: 1,
				http_headers_progress_interval_ms: String(Math.min(requestTimeout / 2, maxProgressInterval)),
			}),
		});
	}

	public async close(): Promise<void> {
		await this.client.close();
	}

	public async open(compose: (target: SandboxTarget) => SandboxPlan): Promise<OpenedSandbox> {
		const { database, connectionSettings, replaceLogTables, replaceMemoryTables } = this.config;
		const [facts] = await this.query<ServerFacts>(serverFactsSql, { database });

		if (Number(facts.databases) === 0) {
			throw new Error(`The sandbox database "${database}" does not exist or is not visible to the sandbox user.`);
		}

		const customFunctions: CustomFunction[] = await this.query<CustomFunction>(customFunctionsSql, {});
		const id: string = composeSandboxId(facts.now, randomBytes(4).toString('hex'));
		const plan: SandboxPlan = compose({
			id,
			database,
			connectionSettings,
			supportsRowIds: Number(facts.rowIdSettings) === 2,
			supportsProjectionDeletes: Number(facts.projectionModeSettings) === 1,
			replaceLogTables,
			replaceMemoryTables,
			reservesTableNameColumns: Number(facts.reservedNameSettings) === 1,
			allowsTimeSeries: Number(facts.timeSeriesSettings) > 0,
			timeSeriesSetting: facts.timeSeriesSetting || null,
			customFunctions,
			permissions: this.config,
		});

		try {
			await this.run(
				id,
				composeSandboxName(id, 'marker', ''),
				(name) => `CREATE TABLE ${name} (expires_at UInt64) ENGINE = MergeTree ORDER BY tuple()`,
			);
			await this.touch(id);

			return { id, objects: await this.createObjects(id, plan) };
		} catch (error) {
			await this.drop(id).catch((dropError: unknown) => {
				console.error(`Failed to drop the sandbox ${id}:`, dropError);
			});

			throw error;
		}
	}

	public async read(
		id: string,
		original: string,
		merged: boolean,
		values: SandboxInputRow = {},
	): Promise<SandboxTableData> {
		const object: StoredObject = findObject(await this.use(id), original, ['source', 'table', 'view', 'dictionary']);
		const { from, params, columns, problem }: ReadSource = await this.composeSource(id, object, values);
		const isStored: boolean = (object.kind === 'table' || object.kind === 'source') && object.engine !== 'Dictionary';
		const hint: string | null = problem ?? unreadableHints.get(object.engine) ?? null;
		const canMerge: boolean = mergingEngineRegex.test(object.engine);
		const isMerged: boolean = merged && canMerge;
		const isOrdered: boolean =
			!isMerged && readEngineSettings(object.engineFull).get('enable_block_number_column') === '1';

		const rowId = "concat(_partition_id, '/', toString(_block_number), '/', toString(_block_offset))";
		const expressions: string[] = [...columns.map(composeDisplayExpression), ...(isOrdered ? [rowId] : [])];
		const suffix: string = isOrdered ? ' ORDER BY _block_number, _block_offset' : '';

		const { maxRows } = this.config;
		const read: SandboxCell[][] = hint
			? []
			: await this.readCells(
					`SELECT ${expressions.join(', ')} FROM ${from}${isMerged ? ' FINAL' : ''}${suffix} LIMIT ${maxRows + 1}`,
					params,
				);
		const rows: SandboxCell[][] = read.slice(0, maxRows);

		return {
			columns: columns.map((column) => toSandboxColumn(column, isStored)),
			rows: isOrdered ? rows.map((row) => row.slice(0, -1)) : rows,
			rowIds: isOrdered && isStored ? rows.map((row) => row[row.length - 1] as string) : null,
			canInsert: isStored,
			canMerge,
			hasMore: read.length > maxRows,
			hint,
		};
	}

	public async insert(id: string, original: string, rows: readonly SandboxInputRow[]): Promise<SandboxInsertOutcome> {
		if (rows.length > this.config.maxRows) {
			throw new Error(`Too many rows to save at once (row limit: ${this.config.maxRows.toLocaleString('en-US')}).`);
		}

		const object: StoredObject = findObject(await this.use(id), original, ['source', 'table']);
		const columns: Map<string, StoredColumn> = new Map(
			(await this.loadColumns(object.table)).map((column): [string, StoredColumn] => [column.name, column]),
		);
		const used: string[] = Array.from(new Set(rows.flatMap((row) => Object.keys(row))));
		const unknown: string | undefined = used.find((name) => !columns.has(name));

		if (unknown !== undefined) {
			throw new Error(`${original} has no column "${unknown}".`);
		}

		const filled: StoredColumn[] = used.map((name) => columns.get(name) as StoredColumn);
		const usesMaterialized: boolean = filled.some((column) => column.defaultKind === 'MATERIALIZED');
		const settings: ClickHouseSettings = {
			...insertSettings,
			...(usesMaterialized && { insert_allow_materialized_columns: 1 }),
		};
		const names: string[] = used.map(quoteIdentifier);

		const inserted: Promise<unknown> = filled.some((column) => rows.some((row) => needsTskv(row[column.name], column)))
			? this.insertText(
					`INSERT INTO ${this.ownTable(id, object.table)} (${names.join(', ')}) FORMAT TSKV`,
					rows.map((row) => composeTskvRow(row, columns)).join(''),
					settings,
				)
			: this.client.insert({
					table: this.ownTable(id, object.table),
					values: rows.map((row) => composeTextRow(row, columns)),
					format: 'JSONStringsEachRow',
					columns: names.length > 0 ? (names as [string, ...string[]]) : undefined,
					clickhouse_settings: this.withConfigured(settings),
				});

		return this.finishInsert(id, inserted);
	}

	public async copyText(
		id: string,
		original: string,
		rowIds: readonly string[] | null,
		values: SandboxInputRow = {},
	): Promise<string> {
		const object: StoredObject = findObject(await this.use(id), original, ['source', 'table', 'view', 'dictionary']);
		const source: ReadSource = await this.composeSource(id, object, values);

		if (source.problem) {
			throw new Error(source.problem);
		}

		const columns: string = composeTransferredColumns(
			source.columns,
			object.engine === 'TimeSeries' ? composeDeclaredColumn : undefined,
		);
		const filter: string = rowIds ? ` WHERE ${composeRowCondition(rowIds)} ORDER BY _block_number, _block_offset` : '';
		const query = `SELECT ${columns} FROM ${source.from}${filter} LIMIT ${this.config.maxRows}`;
		const result = await this.client.query({
			query,
			query_params: source.params,
			format: transferFormat,
			clickhouse_settings: this.withConfigured({
				...(await this.findKnownSettings(copyTextSettings)),
				...(rowIds && { max_query_size: String(Buffer.byteLength(query) + 10000) }),
			}),
		});

		return result.text();
	}

	public async pasteText(id: string, original: string, text: string): Promise<SandboxInsertOutcome> {
		const lines: TransferLines = splitTransferText(text);

		if (!lines.ok) {
			throw new Error(lines.error);
		}

		if (lines.rows.length > this.config.maxRows) {
			throw new Error(`Too many rows to paste at once (row limit: ${this.config.maxRows.toLocaleString('en-US')}).`);
		}

		const object: StoredObject = findObject(await this.use(id), original, ['source', 'table']);
		const columns: string = composeTransferredColumns(await this.loadColumns(object.table));
		const inserted: Promise<void> = this.insertText(
			`INSERT INTO ${this.ownTable(id, object.table)} (${columns}) FORMAT ${transferFormat}`,
			composeTransferText(lines.header, lines.rows),
			insertSettings,
		);

		return this.finishInsert(id, inserted);
	}

	public async copyRows(id: string, original: string, source: SandboxCopySource): Promise<SandboxInsertOutcome> {
		const object: StoredObject = findObject(await this.use(id), original, ['source', 'table']);
		const isMissing = ({ name, defaultKind }: StoredColumn): boolean =>
			name === shardNumberColumn && defaultKind === 'MATERIALIZED' && source.engine !== 'Distributed';
		const columns: string = (await this.loadColumns(object.table))
			.filter((column) => column.defaultKind !== 'ALIAS' && column.defaultKind !== 'EPHEMERAL' && !isMissing(column))
			.map((column) => quoteIdentifier(column.name))
			.join(', ');
		const { stream } = await source.client.exec({
			query: `SELECT ${columns} FROM ${quoteTable(source.table)} LIMIT ${source.limit} FORMAT Native`,
		});

		const inserted: Promise<void> = this.client
			.exec({
				query: `INSERT INTO ${this.ownTable(id, object.table)} (${columns}) FORMAT Native`,
				values: stream,
				clickhouse_settings: this.withConfigured({ ...insertSettings, insert_allow_materialized_columns: 1 }),
			})
			.then((result) => {
				result.stream.resume();
			});

		return this.finishInsert(id, inserted);
	}

	public async deleteRows(id: string, original: string, rowIds: readonly string[]): Promise<string[]> {
		const object: StoredObject = findObject(await this.use(id), original, ['source', 'table']);

		if (rowIds.length === 0) {
			return [];
		}

		const condition: string = composeRowCondition(rowIds);

		const settings: ClickHouseSettings = { max_query_size: String(condition.length + 10000) };

		try {
			await this.run(id, object.table, (name) => `DELETE FROM ${name} WHERE ${condition}`, settings);
		} catch (error) {
			if (!isUnknownIdentifier(error)) {
				throw error;
			}

			console.warn(
				`Deleting rows of "${original}" in the sandbox ${id} with ALTER TABLE, because DELETE FROM failed: ${describeSandboxError(error, this.innerTables)}`,
			);

			await this.run(id, object.table, (name) => `ALTER TABLE ${name} DELETE WHERE ${condition}`, {
				...settings,
				mutations_sync: '1',
			});
		}

		return this.reloadDictionaries(id);
	}

	public async clear(id: string, originals: readonly string[]): Promise<string[]> {
		const cleared: Set<string> = new Set(originals);
		const objects: StoredObject[] = (await this.use(id)).filter(
			({ kind, engine, original }) =>
				cleared.has(original) && (kind === 'table' || kind === 'source') && !enginesWithoutStoredRows.has(engine),
		);

		await Promise.all(objects.map((object) => this.run(id, object.table, (name) => `TRUNCATE TABLE ${name}`)));

		return this.reloadDictionaries(id);
	}

	public async refresh(id: string, original: string): Promise<string[]> {
		const view: StoredObject = findObject(await this.use(id), original, ['view']);

		await this.run(id, view.table, (name) => `SYSTEM REFRESH VIEW ${name}`);
		await this.run(id, view.table, (name) => `SYSTEM WAIT VIEW ${name}`);

		return this.reloadDictionaries(id);
	}

	public async drop(id: string): Promise<void> {
		const objects: StoredObject[] = (await this.listObjects(sandboxNamePrefix(id))).filter(
			({ createdBy }) => createdBy === null,
		);

		const dropAll = async (type: string, kinds: readonly SandboxKind[]): Promise<void> => {
			await Promise.all(
				objects
					.filter((object) => kinds.includes(object.kind))
					.map((object) => this.run(id, object.table, (name) => `DROP ${type} IF EXISTS ${name}`, dropSettings)),
			);
		};

		await dropAll('VIEW', ['view']);
		await dropAll('DICTIONARY', ['dictionary']);
		await dropAll('TABLE', ['table', 'source']);
		await dropAll('TABLE', ['marker']);
	}

	public async sweep(): Promise<void> {
		const objects: StoredObject[] = await this.listObjects(sandboxPrefix);
		const ids: string[] = Array.from(new Set(objects.map((object) => object.id)));

		await Promise.all(
			ids.map(async (id) => {
				const hasMarker: boolean = objects.some((object) => object.id === id && object.kind === 'marker');

				if (await this.hasExpired(id, hasMarker)) {
					await this.drop(id);
				}
			}),
		);
	}

	private async composeSource(id: string, object: StoredObject, values: SandboxInputRow): Promise<ReadSource> {
		const from: string = this.ownTable(id, object.table);
		const columns: StoredColumn[] = await this.loadColumns(object.table);

		if (columns.length > 0) {
			return { from, params: {}, columns, problem: null };
		}

		const parameters: ViewParameter[] = await this.loadParameters(object.table);

		if (parameters.length === 0 || listMissingValues(parameters, values).length > 0) {
			return {
				from,
				params: {},
				columns,
				problem: parameters.length === 0 ? unknownParametersHint : missingValuesHint,
			};
		}

		const call: ViewCall = composeViewCall(parameters, values);
		const view = `${from}(${call.arguments})`;

		return { from: view, params: call.params, columns: await this.describeColumns(view, call.params), problem: null };
	}

	private async loadParameters(table: string): Promise<ViewParameter[]> {
		const { database } = this.config;
		const [view] = await this.query<{ createCommand: string }>(definitionSql, { database, table });

		return view ? readDefinition({ database, createCommand: view.createCommand }).parameters : [];
	}

	private async describeColumns(from: string, params: ViewCall['params']): Promise<StoredColumn[]> {
		const result = await this.client.query({
			query: `SELECT * FROM ${from} LIMIT 0`,
			query_params: params,
			format: transferFormat,
		});
		const [names, types] = (await result.text())
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line) as string[]);

		return names.map((name, index): StoredColumn => ({ name, type: types[index], defaultKind: '' }));
	}

	private async insertText(query: string, text: string, settings: ClickHouseSettings): Promise<void> {
		const { stream } = await this.client.exec({
			query,
			values: Readable.from([text], { objectMode: false }),
			clickhouse_settings: this.withConfigured(settings),
		});

		stream.resume();
	}

	private async finishInsert(id: string, inserted: Promise<unknown>): Promise<SandboxInsertOutcome> {
		const viewFailure: string | null = await inserted.then(
			() => null,
			(error: unknown) => {
				if (!isViewFailure(error)) {
					throw error;
				}

				return describeSandboxError(error, this.innerTables);
			},
		);

		return { viewFailure, reloadFailures: await this.reloadDictionaries(id) };
	}

	private async hasExpired(id: string, hasMarker: boolean): Promise<boolean> {
		const from: string = hasMarker ? ` FROM ${this.ownTable(id, composeSandboxName(id, 'marker', ''))}` : '';
		const [{ now, expiresAt }] = await this.query<{ now: number; expiresAt: number | string }>(
			`SELECT toUnixTimestamp(now()) AS now, ${hasMarker ? 'max(expires_at)' : '0'} AS expiresAt${from}`,
		);

		return now > (Number(expiresAt) || sandboxCreatedAt(id) + this.lifetimeSeconds());
	}

	private async createObjects(id: string, plan: SandboxPlan): Promise<SandboxObject[]> {
		const { steps, problems, warnings, notes, engines } = plan;
		const planned: Set<string> = new Set(steps.map((step) => step.name));
		const failures: Map<string, string> = new Map();
		const innerNames: Map<string, string> = new Map();

		for (const step of steps) {
			const missing: string | undefined = step.requires.find((name) => failures.has(name) || !planned.has(name));

			try {
				if (missing !== undefined) {
					throw new Error(`It needs ${originalOf(missing)}, which was not created.`);
				}

				if (step.statement === null) {
					innerNames.set(
						step.name,
						findObject(await this.listObjects(sandboxNamePrefix(id)), step.object, ['table']).table,
					);
				} else {
					const statement: string = replaceQuotedNames(step.statement, innerNames);

					await this.run(id, step.name, () => statement, createSettings);
				}
			} catch (error) {
				failures.set(step.name, describeSandboxError(error, this.innerTables));
			}
		}

		const looping: Set<string> = new Set(await this.findLoops(id, steps, failures, innerNames));

		const loopingSteps: SandboxStep[] = steps.filter(({ name }) => looping.has(name));

		for (const step of loopingSteps) {
			await this.run(id, step.name, (name) => `DROP VIEW ${name}`);

			problems.set(
				step.object,
				`Not the real behavior. In the sandbox the rows this view writes into ${originalOf(step.writesTo as string)} would come back to it and be written again and again, so it is not created here.`,
			);
		}

		steps.forEach((step) => {
			const failure: string | undefined = failures.get(step.name);

			if (failure !== undefined && !problems.has(step.object)) {
				problems.set(step.object, failure);
			}
		});

		const names: Set<string> = new Set([
			...steps.map((step) => step.object),
			...problems.keys(),
			...warnings.keys(),
			...notes.keys(),
		]);

		return Array.from(names, (name) => ({
			name,
			problem: problems.get(name) ?? null,
			warning: warnings.get(name) ?? null,
			note: notes.get(name) ?? null,
			isLooping: loopingSteps.some(({ object }) => object === name),
			engine: engines.get(name) ?? null,
		}));
	}

	private async findLoops(
		id: string,
		steps: readonly SandboxStep[],
		failures: ReadonlyMap<string, string>,
		innerNames: ReadonlyMap<string, string>,
	): Promise<string[]> {
		const { database } = this.config;
		const prefix: string = sandboxNamePrefix(id);
		const triggers: TriggerRow[] = await this.query<TriggerRow>(triggersSql, { database, prefix });
		const outside: TriggerRow | undefined = triggers.find(
			(trigger) => trigger.database !== database || !this.isOwnTable(id, trigger.name),
		);

		if (outside) {
			throw new Error(
				`The sandbox was removed, because ${outside.database}.${outside.name} would have sent its real rows to it.`,
			);
		}

		const links: TriggerLink[] = triggers.flatMap(({ name, views }) => views.map((view): TriggerLink => [name, view]));
		const nameOf = (name: string): string => innerNames.get(name) ?? name;
		const writes: WriteLink[] = steps
			.filter((step) => !failures.has(step.name))
			.flatMap(({ name, writesTo, createdBy }): WriteLink[] => [
				...(writesTo === undefined ? [] : [[name, nameOf(writesTo)] as WriteLink]),
				...(createdBy === undefined ? [] : [[createdBy, nameOf(name)] as WriteLink]),
			]);

		return findLoopingViews(links, writes);
	}

	private async use(id: string): Promise<StoredObject[]> {
		const objects: StoredObject[] = isSandboxId(id) ? await this.listObjects(sandboxNamePrefix(id)) : [];

		if (!objects.some((object) => object.kind === 'marker')) {
			throw new SandboxGoneError();
		}

		await this.touch(id);

		return objects;
	}

	private async touch(id: string): Promise<void> {
		await this.run(
			id,
			composeSandboxName(id, 'marker', ''),
			(name) => `INSERT INTO ${name} SELECT toUnixTimestamp(now()) + ${this.lifetimeSeconds()}`,
			{ async_insert: 0 },
		);
	}

	private lifetimeSeconds(): number {
		return Math.ceil(this.config.lifetimeMinutes * 60);
	}

	private async reloadDictionaries(id: string): Promise<string[]> {
		const failures: string[] = [];
		const report = (subject: string, error: unknown): void => {
			console.error(`Failed to reload ${subject} in the sandbox ${id}:`, error);
			failures.push(
				`Could not reload ${subject}, so it may not have the latest rows. ${describeSandboxError(error, this.innerTables)}`,
			);
		};

		try {
			const dictionaries: DictionaryRow[] = await this.query<DictionaryRow>(dictionariesSql, {
				database: this.config.database,
				prefix: composeSandboxName(id, 'dictionary', ''),
			});

			for (const dictionary of orderByLoading(dictionaries, this.config.database)) {
				await this.run(id, dictionary, (name) => `SYSTEM RELOAD DICTIONARY ${name}`).catch((error: unknown) => {
					report(`the dictionary ${originalOf(dictionary)}`, error);
				});
			}
		} catch (error) {
			report('the dictionaries', error);
		}

		return failures;
	}

	private async listObjects(prefix: string): Promise<StoredObject[]> {
		const objects: StoredObject[] = (await this.listTables(prefix)).flatMap((row) => {
			const parsed: SandboxName | null = parseSandboxName(row.table);

			return parsed ? [{ ...parsed, ...row, createdBy: null }] : [];
		});
		const owners: StoredObject[] = objects.filter(({ engine }) => engine === 'TimeSeries');

		return owners.length > 0
			? [...objects, ...this.findInnerTables(owners, await this.listTables(innerTablePrefix))]
			: objects;
	}

	private async listTables(prefix: string): Promise<StoredTable[]> {
		return this.query<StoredTable>(objectsSql, { database: this.config.database, prefix });
	}

	private findInnerTables(owners: readonly StoredObject[], tables: readonly StoredTable[]): StoredObject[] {
		const ownersByPattern: Map<string, StoredObject> = new Map(
			owners.flatMap((owner) =>
				listInnerTablePatterns({
					table: { name: owner.table, uuid: owner.uuid, engine: owner.engine },
					definition: { viewTarget: null },
				}).map((pattern): [string, StoredObject] => [pattern, owner]),
			),
		);

		return tables.flatMap((table) => {
			const owner: StoredObject | undefined = listPossiblePatterns(table.table)
				.map((pattern) => ownersByPattern.get(pattern))
				.find((found) => found !== undefined);

			if (!owner) {
				return [];
			}

			const original: string = fillInnerTablePattern(owner.comment, table.table);

			this.innerTables.set(table.table, composeSandboxName(owner.id, 'table', original));

			return [{ ...table, id: owner.id, kind: 'table', original, createdBy: owner.original }];
		});
	}

	private async loadColumns(table: string): Promise<StoredColumn[]> {
		return this.query<StoredColumn>(columnsSql, { database: this.config.database, table });
	}

	private async readCells(query: string, params: ViewCall['params']): Promise<SandboxCell[][]> {
		const result = await this.client.query({ query, query_params: params, format: 'JSONCompactStringsEachRow' });
		const rows = await result.json<string[]>();

		return rows.map((row) => row.map((cell) => (cell === nullText ? null : cell)));
	}

	private async query<T>(query: string, params?: Record<string, unknown>): Promise<T[]> {
		return executeQuery<T>(this.client, query, params);
	}

	private async findKnownSettings(settings: ClickHouseSettings): Promise<ClickHouseSettings> {
		const known: { name: string }[] = await this.query(knownSettingsSql, { names: Object.keys(settings) });
		const names: ReadonlySet<string> = new Set(known.map(({ name }) => name));

		return Object.fromEntries(Object.entries(settings).filter(([name]) => names.has(name)));
	}

	private async run(
		id: string,
		table: string,
		compose: (name: string) => string,
		settings: ClickHouseSettings = {},
	): Promise<void> {
		await this.client.command({
			query: compose(this.ownTable(id, table)),
			clickhouse_settings: this.withConfigured(settings),
		});
	}

	private withConfigured(settings: ClickHouseSettings = {}): ClickHouseSettings {
		return { ...settings, ...this.config.clickhouseSettings };
	}

	private isOwnTable(id: string, table: string): boolean {
		const name: string = this.innerTables.get(table) ?? table;

		return isSandboxId(id) && name.startsWith(sandboxNamePrefix(id));
	}

	private ownTable(id: string, table: string): string {
		if (!this.isOwnTable(id, table)) {
			throw new Error(`"${table}" does not belong to the sandbox.`);
		}

		return quoteTable({ database: this.config.database, table });
	}
}

function isViewFailure(error: unknown): boolean {
	return error instanceof Error && error.message.includes('while pushing to view ');
}

function isUnknownIdentifier(error: unknown): boolean {
	return error instanceof Error && 'type' in error && error.type === 'UNKNOWN_IDENTIFIER';
}

export function describeSandboxError(error: unknown, innerTables: ReadonlyMap<string, string> = new Map()): string {
	const { code, message, type } = (error ?? {}) as { code?: unknown; message?: unknown; type?: unknown };
	const isConnectionError: boolean = code !== undefined && type === undefined;
	const isLoginError: boolean = type === 'AUTHENTICATION_FAILED';

	if (typeof message !== 'string' || isConnectionError || isLoginError || message === 'Timeout error.') {
		return describeDatabaseError(error);
	}

	const named: string = replaceQuotedNames(message, innerTables);
	const text: string = restoreOriginalNames(type === 'ACCESS_DENIED' ? widenGrantTargets(named) : named);
	const view: string | undefined = text.match(/while pushing to view (\S+?)(?:[:.,]?\s|$)/)?.[1];
	const reason: string = text
		.replace(/:? while (?:executing|pushing to view|converting source column)\b[\s\S]*$/i, '')
		.replace(/\s*\(version [^)]*\(official build\)\)\s*$/, '')
		.replace(/\s*\n:\s*(?:Row \d+:|Buffer has gone|Could not print)[\s\S]*$/, '')
		.replace(/^\S+: (?=Not enough privileges)/, '')
		.trim();

	return view ? `${view} failed: ${reason}` : reason;
}

function replaceQuotedNames(source: string, names: ReadonlyMap<string, string>): string {
	return Array.from(names).reduce(
		(text: string, [name, replacement]) =>
			["'", '`'].reduce((edited, quote) => edited.replaceAll(name + quote, () => replacement + quote), text),
		source,
	);
}

function originalOf(table: string): string {
	return parseSandboxName(table)?.original ?? table;
}

function orderByLoading(dictionaries: readonly DictionaryRow[], database: string): string[] {
	const byName: Map<string, DictionaryRow> = new Map(
		dictionaries.map((dictionary): [string, DictionaryRow] => [dictionary.name, dictionary]),
	);
	const visited: Set<string> = new Set();
	const ordered: string[] = [];

	const visit = (name: string): void => {
		if (visited.has(name)) {
			return;
		}

		visited.add(name);

		const dictionary: DictionaryRow | undefined = byName.get(name);

		if (dictionary) {
			[...dictionary.dependencies, ...listTablesOfCondition(dictionary, database)].forEach(visit);
			ordered.push(name);
		}
	};

	dictionaries.forEach((dictionary) => visit(dictionary.name));

	return ordered;
}

function listTablesOfCondition({ createCommand }: DictionaryRow, database: string): string[] {
	const names: NameUse[] = readDefinition({ database, createCommand }).loading?.sourceText?.names ?? [];
	const tables: string[] = [
		...findReads(names, database, database).map(({ name }) => name),
		...findLookups(names, database, [database]).flatMap(({ candidates }) => candidates),
	];

	return tables.map((name) => name.slice(database.length + 1));
}

function findObject(objects: readonly StoredObject[], original: string, kinds: readonly SandboxKind[]): StoredObject {
	const found: StoredObject | undefined = objects
		.filter((object) => object.original === original && kinds.includes(object.kind))
		.sort((left, right) => kinds.indexOf(left.kind) - kinds.indexOf(right.kind))[0];

	if (!found) {
		throw new Error(`${original} is not part of this sandbox.`);
	}

	return found;
}

function composeRowCondition(rowIds: readonly string[]): string {
	const tuples: string[] = rowIds.map((rowId) => {
		const match: RegExpMatchArray | null = rowId.match(rowIdRegex);

		if (!match) {
			throw new Error('The selected rows could not be identified.');
		}

		return `('${match[1]}', ${match[2]}, ${match[3]})`;
	});

	return `(_partition_id, _block_number, _block_offset) IN (${tuples.join(', ')})`;
}

function acceptsNullText(type: string): boolean {
	const { name, isNullable } = parseType(type);

	return isNullable && name !== 'Dynamic';
}

function needsTskv(value: SandboxCell | undefined, { type, defaultKind }: StoredColumn): boolean {
	return value === null
		? parseType(type).name === 'Dynamic' && defaultKind !== ''
		: value !== undefined && nullWordRegex.test(value) && acceptsNullText(type);
}

function composeTextRow(row: SandboxInputRow, columns: ReadonlyMap<string, StoredColumn>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(row)
			.filter(([name, value]) => value !== null || acceptsNullText((columns.get(name) as StoredColumn).type))
			.map(([name, value]) => [name, value ?? nullText]),
	);
}

function composeTskvRow(row: SandboxInputRow, columns: ReadonlyMap<string, StoredColumn>): string {
	const fields: string[] = Object.entries(row).flatMap(([name, value]) => {
		const column: StoredColumn = columns.get(name) as StoredColumn;

		if (value === null && !takesTskvNull(column)) {
			return [];
		}

		return `${escapeText(name).replace(/=/g, '\\=')}=${value === null ? '\\N' : composeTskvCell(value, column.type)}`;
	});

	return `${fields.join('\t')}\n`;
}

function takesTskvNull({ type, defaultKind }: StoredColumn): boolean {
	const { name, isNullable } = parseType(type);

	return isNullable && (defaultKind !== '' || !untypedRegex.test(name));
}

function composeTskvCell(value: string, type: string): string {
	const { name, args }: ParsedType = parseType(type);
	const isDynamicArray: boolean =
		name === 'Dynamic' && !/[\t\n\r]/.test(value) && parseCellValue(value, 'Array(String)') !== null;

	if (verbatimTypeRegex.test(name) || isDynamicArray) {
		return value;
	}

	const isUnescapedTwice: boolean =
		name === 'Variant' && !args.some((member) => parseCellValue(value, member) !== null);

	return isUnescapedTwice ? escapeText(escapeText(value)) : escapeText(value);
}

function escapeText(value: string): string {
	return value.replace(/[\\\t\n\r]/g, (character) => escapes[character]);
}

function composeDeclaredColumn({ name, type }: StoredColumn): string {
	const column: string = quoteIdentifier(name);

	return `CAST(${column}, ${quoteString(type)}) AS ${column}`;
}

function composeTransferredColumns(
	columns: readonly StoredColumn[],
	compose: (column: StoredColumn) => string = ({ name }) => quoteIdentifier(name),
): string {
	const transferred: string[] = columns
		.filter(({ type, defaultKind }) => !computedKinds.has(defaultKind) && !type.startsWith('AggregateFunction('))
		.map(compose);

	if (transferred.length === 0) {
		throw new Error('The table has no columns whose values can be copied or pasted.');
	}

	return transferred.join(', ');
}

function composeDisplayExpression({ name, type, defaultKind }: StoredColumn): string {
	if (defaultKind === 'EPHEMERAL') {
		return 'NULL';
	}

	const column: string = quoteIdentifier(name);

	return type.startsWith('AggregateFunction(') ? `finalizeAggregation(${column})` : column;
}

function toSandboxColumn({ name, type, defaultKind }: StoredColumn, isStored: boolean): SandboxColumn {
	const isVirtual: boolean = defaultKind === 'MATERIALIZED' && name.startsWith('_');
	const isComputed: boolean = !isVirtual && (defaultKind === 'MATERIALIZED' || defaultKind === 'ALIAS');

	return {
		name,
		type,
		kind: defaultKind,
		editable: isStored && !isComputed && !type.startsWith('AggregateFunction('),
	};
}

const serverFactsSql = `
select
    toUnixTimestamp(now()) as now,
    (select count() from system.databases where name = {database: String}) as databases,
    (
        select count()
        from system.merge_tree_settings
        where name in ('enable_block_number_column', 'enable_block_offset_column')
    ) as rowIdSettings,
    (
        select count()
        from system.merge_tree_settings
        where name = 'lightweight_mutation_projection_mode'
    ) as projectionModeSettings,
    (
        select count()
        from system.settings
        where name = 'allow_reserved_column_names' and value = '0'
    ) as reservedNameSettings,
    (
        select max(name)
        from system.settings
        where name in ('enable_time_series_table', 'allow_experimental_time_series_table')
    ) as timeSeriesSetting,
    (
        select count()
        from system.settings
        where name in ('enable_time_series_table', 'allow_experimental_time_series_table') and value = '1'
    ) as timeSeriesSettings
`;

const knownSettingsSql = `
select name
from system.settings
where name in ({names: Array(String)})
`;

const customFunctionsSql = `
select
    name,
    toString(origin) as origin,
    create_query as createCommand
from system.functions
where origin != 'System'
`;

const dictionariesSql = `
select
    name,
    create_table_query as createCommand,
    loading_dependencies_table as dependencies
from system.tables
where database = {database: String} and startsWith(name, {prefix: String})
`;

const objectsSql = `
select
    name as table,
    toString(uuid) as uuid,
    engine,
    engine_full as engineFull,
    comment
from system.tables
where database = {database: String} and startsWith(name, {prefix: String})
`;

const columnsSql = `
select
    name,
    type,
    default_kind as defaultKind
from system.columns
where database = {database: String} and table = {table: String}
order by position
`;

const definitionSql = `
select create_table_query as createCommand
from system.tables
where database = {database: String} and name = {table: String}
`;

const triggersSql = `
select
    database,
    name,
    arrayFilter(
        (view, viewDatabase) -> viewDatabase = {database: String} and startsWith(view, {prefix: String}),
        dependencies_table,
        dependencies_database
    ) as views
from system.tables
where notEmpty(views)
`;
