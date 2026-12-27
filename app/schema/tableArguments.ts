/**
 * Finds the table that a function or an engine gets in its arguments. The list and the rules follow
 * src/Databases/DDLDependencyVisitor.cpp of ClickHouse (Copyright 2016-2026 ClickHouse, Inc., Apache License 2.0).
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
 * The counts are those of ClickHouse 26.11 and newer. timeSeriesSelector has two of them: in 26.11 the times and the
 * columns are arguments too, in 27.1 they have names. Arguments with names are not counted.
 *
 * To support a new function or engine, add it to `tableArgumentRules`. `dictGet*` stands for every name that starts with
 * dictGet. The tests take their cases from this list.
 */
import { readName, type Expression, type FunctionCall, type Name, type SourceRange } from './parser';

export type TableArgumentKind = 'dictionary' | 'join-table' | 'dictionary-table' | 'other';

export type TableArgumentRule = {
	functions: readonly string[];
	kind: TableArgumentKind;
	position: number;
	form: 'full-name' | 'separate' | 'by-count' | 'by-dot';
	separateAt?: readonly number[];
};

export type TableArgument = SourceRange & {
	database: string | null;
	table: string | null;
} & (
		| { form: 'text'; isString: boolean }
		| { form: 'names'; names: readonly Name[] }
		| { form: 'separate'; databaseRange: SourceRange }
	);

type ArgumentText = {
	text: string;
	isString: boolean;
	names: readonly Name[];
};

export const tableArgumentRules: readonly TableArgumentRule[] = [
	{
		functions: ['dictGet*', 'dictHas', 'dictIsIn', 'naiveBayesClassifier*'],
		kind: 'dictionary',
		position: 0,
		form: 'full-name',
	},
	{ functions: ['joinGet*'], kind: 'join-table', position: 0, form: 'full-name' },
	{ functions: ['dictionary'], kind: 'dictionary-table', position: 0, form: 'full-name' },
	{ functions: ['Dictionary'], kind: 'other', position: 0, form: 'full-name' },
	{
		functions: [
			'merge',
			'Merge',
			'Buffer',
			'hasColumnInTable',
			'mergeTreeIndex',
			'mergeTreeProjection',
			'mergeTreeTextIndex',
			'mergeTreeAnalyzeIndexes',
			'mergeTreeCodecBlockCounts',
		],
		kind: 'other',
		position: 0,
		form: 'separate',
	},
	{ functions: ['Distributed'], kind: 'other', position: 1, form: 'separate' },
	{
		functions: ['remote', 'remoteSecure', 'cluster', 'clusterAllReplicas', 'Remote', 'RemoteSecure'],
		kind: 'other',
		position: 1,
		form: 'by-dot',
	},
	{
		functions: [
			'loop',
			'Alias',
			'timeSeriesSamples',
			'timeSeriesData',
			'timeSeriesTags',
			'timeSeriesTimeRanges',
			'timeSeriesMetricFamilies',
			'timeSeriesMetrics',
		],
		kind: 'other',
		position: 0,
		form: 'by-count',
		separateAt: [2],
	},
	{ functions: ['timeSeriesSelector'], kind: 'other', position: 0, form: 'by-count', separateAt: [3, 6] },
	{ functions: ['prometheusQuery'], kind: 'other', position: 0, form: 'by-count', separateAt: [4] },
	{ functions: ['prometheusQueryRange'], kind: 'other', position: 0, form: 'by-count', separateAt: [6] },
];

export function findTableArgumentRule(name: string): TableArgumentRule | null {
	const matches = (pattern: string): boolean =>
		pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern;

	return tableArgumentRules.find(({ functions }) => functions.some(matches)) ?? null;
}

export function readTableArgument(call: FunctionCall, rule: TableArgumentRule): TableArgument | null {
	const args: Expression[] = (call.arguments ?? []).filter((argument) => !isNamedArgument(argument));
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

function isNamedArgument(argument: Expression): boolean {
	return (
		argument.kind === 'settings' ||
		(argument.kind === 'function' && argument.name === 'equals' && argument.arguments?.[0]?.kind === 'identifier')
	);
}
