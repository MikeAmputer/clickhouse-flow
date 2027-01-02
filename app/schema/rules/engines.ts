/**
 * How to read the arguments of an engine. `engineRules` is the only list of engines that need a rule. Positions start at 0.
 *
 *   table           the name of a table, see tableArguments.ts
 *   link            the engine passes rows on to that table, or reads them from it
 *   isRemote        that table is on another server
 *   clusterAt       the name of a cluster
 *   pathAt          a path on the disk
 *   urlAt           a URL, whose host depends on the environment, but not the path. Or the name of a named collection
 *   environmentAt   hosts, clusters, users and passwords: they differ between two environments with the same schema
 *   keysAt          the same for S3, where the keys are optional: S3(url, 'id', 'secret', ...), S3(url, 'CSV', 'gzip')
 *
 * A Replicated or Shared engine is read as its base engine:
 *
 *   ReplicatedReplacingMergeTree('/path', 'replica', version)   becomes   ReplacingMergeTree(version)
 *
 * SharedMergeTree is from ClickHouse Cloud. The path is in Keeper.
 *
 * To support a new engine, add it here. The tests of tables in arguments take their cases from this list.
 */
import { replaceRange, type Edit } from '@/app/schema/edits';
import type { Expression, FunctionCall } from '@/app/schema/parser';
import { readArgumentText, readTableArgument, type TableArgument, type TableArgumentRule } from './tableArguments';

export type EngineLinkKind = 'distributed' | 'buffer' | 'dictionary';

export type EngineRule = {
	names: readonly string[];
	table?: TableArgumentRule;
	link?: EngineLinkKind;
	isRemote?: boolean;
	clusterAt?: number;
	pathAt?: number;
	urlAt?: number;
	environmentAt?: readonly number[];
	keysAt?: readonly number[];
};

export type UnlinkedTable = {
	table: TableArgument | null;
	isRemote: boolean;
};

export type EngineLink = {
	kind: EngineLinkKind;
	table: TableArgument;
	cluster: string | null;
};

type StringLiteral = Extract<Expression, { kind: 'string' }>;

export type EnvironmentArguments = {
	url: StringLiteral | null;
	hidden: Expression[];
};

const s3CompressionRegex = /^(?:auto|none|gzip|gz|deflate|brotli|br|xz|lzma|zstd|zst|lz4|bz2|snappy)$/i;

export const engineRules: readonly EngineRule[] = [
	{
		names: ['Distributed'],
		table: { kind: 'other', position: 1, form: 'separate' },
		link: 'distributed',
		clusterAt: 0,
		environmentAt: [0],
	},
	{ names: ['Buffer'], table: { kind: 'other', position: 0, form: 'separate' }, link: 'buffer' },
	{ names: ['Dictionary'], table: { kind: 'other', position: 0, form: 'full-name' }, link: 'dictionary' },
	{ names: ['Merge'], table: { kind: 'other', position: 0, form: 'separate', isPattern: true } },
	{ names: ['Remote', 'RemoteSecure'], table: { kind: 'other', position: 1, form: 'by-dot' }, isRemote: true },
	{ names: ['Alias'], table: { kind: 'other', position: 0, form: 'by-count', separateAt: [2] } },
	{ names: ['Kafka'], environmentAt: [0, 2] },
	{ names: ['PostgreSQL', 'MySQL'], environmentAt: [0, 1, 3, 4] },
	{ names: ['URL'], urlAt: 0 },
	{ names: ['S3'], urlAt: 0, keysAt: [1, 2] },
	{ names: ['File'], pathAt: 1 },
];

export function findEngineRule(name: string): EngineRule | null {
	return engineRules.find(({ names }) => names.includes(name)) ?? null;
}

export function readEngineLink(engine: FunctionCall): EngineLink | null {
	const { table: tableRule, link, clusterAt }: Partial<EngineRule> = findEngineRule(engine.name) ?? {};
	const table: TableArgument | null = tableRule ? readTableArgument(engine, tableRule) : null;
	const cluster: Expression | undefined = clusterAt === undefined ? undefined : engine.arguments?.[clusterAt];

	return link && table ? { kind: link, table, cluster: readArgumentText(cluster)?.text || null } : null;
}

export function readUnlinkedTable(engine: FunctionCall): UnlinkedTable | null {
	const { table: tableRule, link, isRemote = false }: Partial<EngineRule> = findEngineRule(engine.name) ?? {};

	if (!tableRule || link) {
		return null;
	}

	const table: TableArgument | null = readTableArgument(engine, tableRule);

	return { table: table?.table ? table : null, isRemote };
}

export function readJoinKeys({ name, arguments: args }: FunctionCall): string[] | null {
	return name === 'Join' ? (args ?? []).slice(2).flatMap((key) => readArgumentText(key)?.text ?? []) : null;
}

export function findPathArgument({ name, arguments: args }: FunctionCall): Expression | null {
	const position: number | undefined = findBaseEngine(name) ? 0 : findEngineRule(name)?.pathAt;

	return position === undefined ? null : (args?.[position] ?? null);
}

export function findEnvironmentArguments({ name, arguments: args }: FunctionCall): EnvironmentArguments {
	const { urlAt, environmentAt = [], keysAt = [] }: Partial<EngineRule> = findEngineRule(name) ?? {};
	const first: Expression | undefined = urlAt === undefined ? undefined : args?.[urlAt];
	const url: StringLiteral | null = first?.kind === 'string' ? first : null;
	const hidden: readonly number[] = [...environmentAt, ...(hasKeys(args ?? []) ? keysAt : [])];

	return { url, hidden: [...(first && !url ? [first] : []), ...hidden.flatMap((position) => args?.[position] ?? [])] };
}

export function findBaseEngine(name: string): string | null {
	return name.match(/^(?:Replicated|Shared)(\w*MergeTree)$/)?.[1] ?? null;
}

export function removeReplicaArguments({ name, nameRange, arguments: args, end }: FunctionCall): Edit[] {
	const [path, replica, ...others]: Expression[] = args ?? [];
	const hasReplicaArguments: boolean = path?.kind === 'string' && replica?.kind === 'string';

	if (findBaseEngine(name) === null || !args || (args.length > 0 && !hasReplicaArguments)) {
		return [];
	}

	return others.length > 0
		? [replaceRange({ start: path.start, end: others[0].start }, '')]
		: [replaceRange({ start: nameRange.end, end }, '')];
}

function hasKeys([, access, third]: readonly Expression[]): boolean {
	const isUnsigned: boolean = readArgumentText(access)?.text.toUpperCase() === 'NOSIGN';

	return !isUnsigned && third?.kind === 'string' && !s3CompressionRegex.test(third.value);
}
