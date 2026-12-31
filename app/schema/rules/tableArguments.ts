/**
 * Finds the table that a function or an engine gets in its arguments. functions.ts and engines.ts say which argument it
 * is. The lists there and the rules here follow src/Databases/DDLDependencyVisitor.cpp of ClickHouse (Copyright 2016-2026
 * ClickHouse, Inc., Apache License 2.0).
 *
 * In these arguments a name without quotes means the same as a string, so there are four ways to write a full name. The
 * database and the table may also be two arguments:
 *
 *   dictGet('shop.countries', ...)       text
 *   dictGet(`shop.countries`, ...)       text
 *   dictGet(shop.countries, ...)         names
 *   dictGet(`shop`.`countries`, ...)     names
 *   merge('shop', '^orders')             separate
 *
 * This is true only for arguments. In other places `n.x` in backticks is one name, such as a column of a Nested.
 *
 * Which form is allowed depends on the function:
 *
 *   full-name   one argument
 *   separate    two arguments
 *   by-count    two arguments if there are `separateAt` of them in total: loop('shop', 'orders'), loop(shop.orders)
 *   by-dot      one argument if it has a dot: remote('host', 'shop.orders', 'user'), remote('host', 'shop', 'orders')
 *
 * dictGet, dictHas, joinGet, dictionary() and the like also take a constant instead of a name. ClickHouse looks for an
 * alias first, and only then for a dictionary with that name. A column is never meant, because it is not a constant:
 *
 *   WITH 'shop.countries' AS d SELECT dictGet(d, ...)        alias, `literal` is the string that it stands for
 *   dictGet(concat('shop', '.countries'), ...)               computed, we cannot read it
 *
 * loop(), mergeTreeIndex() and the like read one table of the same server. Their `kind` is `table`, and they are linked to it.
 * They take no alias. If a part of the name is computed, as in loop(currentDatabase(), 'orders'), we do not know the table.
 *
 * merge() and ENGINE = Merge get a regular expression instead of the name of a table. `isPattern` says so.
 *
 * assignCentroid(vec, 'shop.centroids') also takes an array instead of a name. `mayBeArray` says so.
 *
 * names.ts follows the aliases for all features, and passes what the name stands for to `readNameArgument`.
 *
 * The counts are those of ClickHouse 26.11 and newer. timeSeriesSelector has two of them: in 26.11 the times and the
 * columns are arguments too, in 27.1 they have names. Arguments with names are not counted.
 */
import { readName, type Expression, type FunctionCall, type Name, type SourceRange } from '@/app/schema/parser';
import { isNamedArgument } from './expressions';

export type TableArgumentKind = 'dictionary' | 'join-table' | 'dictionary-table' | 'table' | 'other';

export type TableArgumentRule = {
	kind: TableArgumentKind;
	position: number;
	form: 'full-name' | 'separate' | 'by-count' | 'by-dot';
	separateAt?: readonly number[];
	mayBeArray?: boolean;
	isPattern?: boolean;
};

export type TableArgument = SourceRange & {
	database: string | null;
	table: string | null;
} & (
		| { form: 'text'; isString: boolean }
		| { form: 'names'; names: readonly Name[] }
		| { form: 'separate'; databaseRange: SourceRange }
		| { form: 'alias'; literal: SourceRange }
	);

type ArgumentText = {
	text: string;
	isString: boolean;
	names: readonly Name[];
};

export function findNameArgument(call: FunctionCall, rule: TableArgumentRule | null): Expression | null {
	return rule && rule.kind !== 'table' && rule.kind !== 'other'
		? (listTableArguments(call)[rule.position] ?? null)
		: null;
}

export function listNameParts(call: FunctionCall, rule: TableArgumentRule): Expression[] {
	const args: Expression[] = listTableArguments(call);
	const hasDot: boolean = readArgumentText(args[rule.position])?.text.includes('.') ?? false;

	return args.slice(rule.position, rule.position + (isSeparate(rule, args.length, hasDot) ? 2 : 1));
}

export function readNameArgument(
	call: FunctionCall,
	rule: TableArgumentRule,
	name: Expression,
	value: Expression,
): TableArgument | null {
	if (value === name) {
		return readTableArgument(call, rule);
	}

	const read: TableArgument | null =
		value.kind === 'string' ? readTableArgument({ ...call, arguments: [value] }, rule) : null;

	return (
		read && {
			form: 'alias',
			literal: { start: value.start, end: value.end },
			database: read.database,
			table: read.table,
			start: name.start,
			end: name.end,
		}
	);
}

export function readTableArgument(call: FunctionCall, rule: TableArgumentRule): TableArgument | null {
	const args: Expression[] = listTableArguments(call);
	const first: Expression | undefined = args[rule.position];
	const second: Expression | undefined = args[rule.position + 1];
	const argument: ArgumentText | null = readArgumentText(first);

	if (!first || !argument) {
		return null;
	}

	const { text, isString, names }: ArgumentText = argument;
	const { start, end }: SourceRange = first;
	const dot: number = text.indexOf('.');

	if (isSeparate(rule, args.length, dot > 0)) {
		return second && names.length <= 1
			? {
					form: 'separate',
					database: text,
					table: readArgumentText(second)?.text ?? null,
					databaseRange: { start, end },
					start,
					end: second.end,
				}
			: null;
	}

	if (names.length > 2) {
		return null;
	}

	const parts = {
		database: dot > 0 ? text.slice(0, dot) : null,
		table: dot > 0 ? text.slice(dot + 1) : text,
		start,
		end,
	};

	return names.length === 2 || (names.length === 1 && dot <= 0)
		? { form: 'names', names, ...parts }
		: { form: 'text', isString, ...parts };
}

export function readArgumentText(argument: Expression | undefined): ArgumentText | null {
	switch (argument?.kind) {
		case 'string':
			return { text: argument.value, isString: true, names: [] };
		case 'identifier':
			return { text: readName(argument), isString: false, names: argument.parts };
		default:
			return null;
	}
}

function isSeparate({ form, position, separateAt = [] }: TableArgumentRule, count: number, hasDot: boolean): boolean {
	switch (form) {
		case 'full-name':
			return false;
		case 'separate':
			return true;
		case 'by-count':
			return separateAt.includes(count);
		case 'by-dot':
			return !hasDot && count > position + 1;
	}
}

function listTableArguments(call: FunctionCall): Expression[] {
	return (call.arguments ?? []).filter((argument) => !isNamedArgument(argument));
}
