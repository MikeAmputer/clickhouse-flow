/**
 * Which tables a function or an engine may read when there is no link to them: the exact table is not known, or it may be
 * on another server. The result is a test for a table, or null if there is no table in the arguments.
 *
 *   merge('shop', '^orders'), Merge(REGEXP('^shop'), '^orders')   every table with a matching name
 *   merge('^orders'), Merge(currentDatabase(), '^orders')         the same in the database of the object itself
 *   remote('host', shop.orders), loop(shop.orders), Alias('shop', 'orders')   this table, if it is loaded
 *   remote('host', merge('shop', '^orders'))                      a function in the arguments is read in the same way
 *
 *   dictGet(concat('shop', '.countries'), ...)                    every dictionary, and joinGet() every Join table
 *
 * If a name is computed, any table is possible: remote('host', currentDatabase(), 'orders') reads `orders` in the database of
 * the object itself, and remote('host', concat('sh', 'op'), 'orders') an `orders` in any database.
 */
import type { Expression, FunctionCall } from '@/app/schema/parser';
import { createRegexTest, type TextTest } from '@/app/schema/patterns';
import { findEngineRule } from './engines';
import { findFunctionRule } from './functions';
import {
	listNameParts,
	readArgumentText,
	readTableArgument,
	type TableArgument,
	type TableArgumentKind,
	type TableArgumentRule,
} from './tableArguments';

export type LookupKind = 'dictionary' | 'join-table';

export type TableTest = (database: string, table: string, lookup: LookupKind | null) => boolean;

const isAnything: TextTest = () => true;

const lookupKinds: Partial<Record<TableArgumentKind, LookupKind>> = {
	dictionary: 'dictionary',
	'dictionary-table': 'dictionary',
	'join-table': 'join-table',
};

export function isLookup({ name }: FunctionCall): boolean {
	const kind: TableArgumentKind | undefined = findFunctionRule(name)?.table?.kind;

	return kind === 'dictionary' || kind === 'join-table';
}

export function readPossibleTables(call: FunctionCall, ownDatabase: string): TableTest | null {
	const rule: TableArgumentRule | null = findFunctionRule(call.name)?.table ?? findEngineRule(call.name)?.table ?? null;
	const own: TableTest | null =
		rule && (rule.isPattern ? readPattern(call, ownDatabase) : readTable(call, rule, ownDatabase));
	const tests: TableTest[] = [
		own,
		...(call.arguments ?? []).map((argument) =>
			argument.kind === 'function' ? readPossibleTables(argument, ownDatabase) : null,
		),
	].filter((test) => test !== null);

	return tests.length > 0 ? (...table) => tests.some((test) => test(...table)) : null;
}

function readTable(call: FunctionCall, rule: TableArgumentRule, ownDatabase: string): TableTest | null {
	const argument: TableArgument | null = readTableArgument(call, rule);

	if (argument && argument.table !== null) {
		return (database, table) => database === (argument.database ?? ownDatabase) && table === argument.table;
	}

	const [first, second]: Expression[] = listNameParts(call, rule);
	const kind: LookupKind | undefined = lookupKinds[rule.kind];

	if (first && kind) {
		return (database, table, lookup) => lookup === kind;
	}

	if (!first || !second) {
		return null;
	}

	const isDatabase: TextTest = readDatabase(first, (database) => database === ownDatabase);
	const name: string | undefined = readArgumentText(second)?.text;

	return (database, table) => isDatabase(database) && (name === undefined || table === name);
}

function readPattern({ arguments: args }: FunctionCall, ownDatabase: string): TableTest {
	const [first, second]: Expression[] = args ?? [];
	const isOwn: TextTest = (database) => database === ownDatabase;
	const isDatabase: TextTest = second ? readDatabase(first, isOwn) : isOwn;
	const pattern: string | undefined = readArgumentText(second ?? first)?.text;
	const isTable: TextTest = (pattern === undefined ? null : createRegexTest(pattern)) ?? isAnything;

	return (database, table) => isDatabase(database) && isTable(table);
}

function readDatabase(argument: Expression, isOwn: TextTest): TextTest {
	const name: string | undefined = readArgumentText(argument)?.text;

	if (name !== undefined) {
		return (database) => database === name;
	}

	if (argument.kind !== 'function') {
		return isAnything;
	}

	switch (argument.name.toLowerCase()) {
		case 'currentdatabase':
			return isOwn;
		case 'regexp': {
			const pattern: string | undefined = readArgumentText(argument.arguments?.[0])?.text;

			return (pattern === undefined ? null : createRegexTest(pattern)) ?? isAnything;
		}
		default:
			return isAnything;
	}
}
