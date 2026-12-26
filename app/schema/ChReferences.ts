/**
 * References to other ClickHouse objects in a definition:
 *
 *   FROM database.table, JOIN database.table, x IN database.table, in(x, database.table)
 *   dictionary('database.dictionary'), where the name may also be an identifier
 *   dictGet*('database.dictionary', ...), dictHas(...), dictIsIn(...)
 *   joinGet*('database.table', ...), where the name may also be an identifier
 *
 * ClickHouse adds the database to most names in the definitions that it stores, so a name without one belongs to a
 * common table or a column. It keeps the name given to joinGet, and the query of a dictionary source, as written.
 *
 * A bare name given to joinGet is in the database of the session that runs the query. In materialized views and column
 * defaults, ClickHouse 26.3 and newer reads the default database instead, so that one is tried first for them.
 */
import type { ChTable } from '@/app/db/tables';
import { qualifyName } from './ChDefinition';
import {
	walkQuery,
	walkStatement,
	type CommonTableNames,
	type CreateStatement,
	type Expression,
	type FunctionCall,
	type Name,
	type Query,
	type TableSource,
	type Visitor,
} from './parser';

export type TableRead = {
	name: string;
	isJoin: boolean;
	mayBeColumn: boolean;
};

type ReadKind = (typeof readOrder)[number];

type FoundRead = TableRead & {
	kind: ReadKind;
	qualifier: string | null;
	position: number;
};

const readOrder = ['from', 'from-dictionary', 'comma', 'join', 'join-dictionary', 'in', 'in-function'] as const;
const setFunctionRegex =
	/^(?:in|notIn|nullIn|notNullIn|globalIn|globalNotIn|globalNullIn|globalNotNullIn)(?:IgnoreSet)?$/;
const dictionaryFunctionRegex = /^dict(?:Get\w*|Has|IsIn)$/;
const joinFunctionRegex = /^joinGet/;

export const serverDefaultDatabase = 'default';

export function findStatementReads(statement: CreateStatement, database: string): TableRead[] {
	return findReads((visitor) => walkStatement(statement, visitor), database, null);
}

export function findSourceQueryReads(query: Query, database: string): TableRead[] {
	return findReads((visitor) => walkQuery(query, visitor), database, serverDefaultDatabase);
}

export function findJoinGetDatabases({ engine, database }: ChTable): [string, ...string[]] {
	return engine === 'View' || database === serverDefaultDatabase ? [database] : [serverDefaultDatabase, database];
}

export function findLookups(statement: CreateStatement, table: ChTable): [string, ...string[]][] {
	const [first, ...others] = findJoinGetDatabases(table);
	const lookups: { names: [string, ...string[]]; position: number }[] = [];

	walkStatement(statement, {
		visitExpression: (expression) => {
			const parts: string[] | null = expression.kind === 'function' ? readLookupName(expression) : null;

			if (!parts) {
				return;
			}

			const [name] = parts;
			const isDictionary: boolean = expression.kind === 'function' && dictionaryFunctionRegex.test(expression.name);

			lookups.push({
				names:
					parts.length === 2 || isDictionary || name.includes('.')
						? [parts.length === 2 ? parts.join('.') : qualifyName(name, table.database)]
						: [`${first}.${name}`, ...others.map((database) => `${database}.${name}`)],
				position: expression.start,
			});
		},
	});

	return lookups.sort((a, b) => a.position - b.position).map(({ names }) => names);
}

function readLookupName({ name, arguments: args }: FunctionCall): string[] | null {
	const [target] = args ?? [];

	if (target?.kind === 'string' && (dictionaryFunctionRegex.test(name) || joinFunctionRegex.test(name))) {
		return [target.value];
	}

	return target?.kind === 'identifier' && target.parts.length <= 2 && joinFunctionRegex.test(name)
		? target.parts.map(({ text }) => text)
		: null;
}

function findReads(walk: (visitor: Visitor) => void, database: string, defaultDatabase: string | null): TableRead[] {
	const reads: FoundRead[] = [];
	const localQualifiers: Set<string> = new Set();

	const addName = (
		kind: ReadKind,
		parts: Name[],
		commonTables: CommonTableNames,
		position: number,
		mayBeColumn: boolean = false,
	): void => {
		const [first, second] = parts;
		const isKnown: boolean = parts.length === 2 || (defaultDatabase !== null && !commonTables.has(first.text));

		if (isKnown && parts.length <= 2) {
			const name: string = second ? `${first.text}.${second.text}` : `${defaultDatabase}.${first.text}`;

			reads.push({
				kind,
				name,
				isJoin: kind !== 'from',
				mayBeColumn,
				qualifier: kind.startsWith('in') && second ? first.text : null,
				position,
			});
		}
	};

	walk({
		visitTable: ({ source, alias }: TableSource, join, commonTables) => {
			const kind = join === 'first' ? 'from' : join;

			if (alias) {
				localQualifiers.add(alias.text);
			}

			if (source.kind === 'table' && !source.isString) {
				addName(kind, source.database ? [source.database, source.table] : [source.table], commonTables, source.start);

				if (source.database) {
					localQualifiers.add(source.table.text);
				}
			}

			const dictionary: string | null = source.kind === 'function' ? readDictionaryName(source) : null;

			if (dictionary) {
				reads.push({
					kind: kind === 'comma' ? kind : `${kind}-dictionary`,
					name: qualifyName(dictionary, database),
					isJoin: kind !== 'from',
					mayBeColumn: false,
					qualifier: null,
					position: source.start,
				});
			}
		},
		visitCommonTable: ({ name }) => {
			localQualifiers.add(name.text);
		},
		visitExpression: (expression, commonTables) => {
			if (expression.alias) {
				localQualifiers.add(expression.alias.text);
			}

			const set: Expression | null = expression.kind === 'function' ? readSet(expression) : null;

			if (expression.kind !== 'function' || set?.kind !== 'identifier') {
				return;
			}

			addName(expression.isOperator ? 'in' : 'in-function', set.parts, commonTables, set.start, set.parts.length === 1);
		},
	});

	return reads
		.sort((a, b) => readOrder.indexOf(a.kind) - readOrder.indexOf(b.kind) || a.position - b.position)
		.map(({ name, isJoin, mayBeColumn, qualifier }) => ({
			name,
			isJoin,
			mayBeColumn: mayBeColumn || (qualifier !== null && localQualifiers.has(qualifier)),
		}));
}

function readSet({ name, arguments: args }: FunctionCall): Expression | null {
	return setFunctionRegex.test(name) && args?.length === 2 ? args[1] : null;
}

function readDictionaryName({ name, arguments: args }: FunctionCall): string | null {
	const [target] = args ?? [];

	if (name.toLowerCase() !== 'dictionary' || args?.length !== 1) {
		return null;
	}

	return target.kind === 'string'
		? target.value
		: target.kind === 'identifier'
			? target.parts.map(({ text }) => text).join('.')
			: null;
}
