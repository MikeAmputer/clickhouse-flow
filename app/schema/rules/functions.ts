/**
 * How to read the call of a function. `functionRules` is the only list of functions that need a rule of their own. All
 * others are read like lower(name): each argument is a value.
 *
 *   table             an argument is the name of a table, see tableArguments.ts
 *   columnsAt         an argument names the columns to read from that table: 'title' or ('title', 'code')
 *   setAt             an argument may be a table: in(id, shop.orders), the same as id IN shop.orders
 *   ignoresAsterisk   count(*) is the number of rows, and does not read the columns
 *   countsRows        EXISTS (SELECT ...) only asks if there are rows
 *   multipliesRows    arrayJoin(tags) returns a row for every tag
 *   isStreamTime      without arguments, it reads the column of the WATERMARK of a STREAM. We do not follow it
 *   hasManyColumns    untuple(t) is several output columns. We do not know their names
 *   takesLambda       the first argument is a lambda, or only the name of a function: arrayMap(lower, names)
 *   reach             what the function uses outside of tables: files of the server, a service on the internet, a counter
 *                     in Keeper. The sandbox does not run such a function by default
 *
 * `dictGet*` stands for every name that starts with dictGet. The first rule that matches is used, so the rule for
 * dictGetHierarchy stands before it. Names are compared as ClickHouse does: with the case, unless `ignoresCase` is true.
 *
 * `readCall` applies the rule to a call, and all features use its result. `values` are the arguments that are only values.
 * An argument that is the name of a table without quotes is not one of them, because it is never a column.
 *
 * To support a new function, add it here. The tests of tables in arguments take their cases from this list.
 */
import type { Expression, FunctionCall, Identifier, Query } from '@/app/schema/parser';
import { readStrings } from './expressions';
import { findNameArgument, type TableArgumentRule } from './tableArguments';

export { isAggregateFunction } from './aggregates';

export type FunctionReach = 'file' | 'ai-service' | 'counter';

export type FunctionRule = {
	names: readonly string[];
	ignoresCase?: boolean;
	table?: TableArgumentRule;
	columnsAt?: number;
	setAt?: number;
	ignoresAsterisk?: boolean;
	countsRows?: boolean;
	multipliesRows?: boolean;
	isStreamTime?: boolean;
	hasManyColumns?: boolean;
	takesLambda?: boolean;
	reach?: FunctionReach;
};

export type CallReading = {
	values: Expression[];
	tableName: Expression | null;
	tableColumns: string[] | null;
	set: Identifier | null;
	countedQuery: Query | null;
	multipliesRows: boolean;
	isStreamTime: boolean;
	hasManyColumns: boolean;
};

const dictionaryName: TableArgumentRule = { kind: 'dictionary', position: 0, form: 'full-name' };

export const functionRules: readonly FunctionRule[] = [
	{
		names: [
			'dictHas',
			'dictIsIn',
			'dictGetHierarchy',
			'dictGetRoot',
			'dictGetChildren',
			'dictGetDescendants',
			'naiveBayesClassifier*',
			'predictXGBoost',
		],
		table: dictionaryName,
	},
	{ names: ['dictGet*'], table: dictionaryName, columnsAt: 1 },
	{ names: ['assignCentroid'], table: { ...dictionaryName, position: 1, mayBeArray: true } },
	{ names: ['joinGet*'], table: { kind: 'join-table', position: 0, form: 'full-name' }, columnsAt: 1 },
	{ names: ['dictionary'], table: { kind: 'dictionary-table', position: 0, form: 'full-name' } },
	{
		names: [
			'merge',
			'hasColumnInTable',
			'mergeTreeIndex',
			'mergeTreeProjection',
			'mergeTreeTextIndex',
			'mergeTreeAnalyzeIndexes',
			'mergeTreeCodecBlockCounts',
		],
		table: { kind: 'other', position: 0, form: 'separate' },
	},
	{
		names: ['remote', 'remoteSecure', 'cluster', 'clusterAllReplicas'],
		table: { kind: 'other', position: 1, form: 'by-dot' },
	},
	{
		names: [
			'loop',
			'timeSeriesSamples',
			'timeSeriesData',
			'timeSeriesTags',
			'timeSeriesTimeRanges',
			'timeSeriesMetricFamilies',
			'timeSeriesMetrics',
		],
		table: { kind: 'other', position: 0, form: 'by-count', separateAt: [2] },
	},
	{ names: ['timeSeriesSelector'], table: { kind: 'other', position: 0, form: 'by-count', separateAt: [3, 6] } },
	{ names: ['prometheusQuery'], table: { kind: 'other', position: 0, form: 'by-count', separateAt: [4] } },
	{ names: ['prometheusQueryRange'], table: { kind: 'other', position: 0, form: 'by-count', separateAt: [6] } },
	{
		names: [
			'in',
			'notIn',
			'nullIn',
			'notNullIn',
			'globalIn',
			'globalNotIn',
			'globalNullIn',
			'globalNotNullIn',
			'inIgnoreSet',
			'notInIgnoreSet',
			'nullInIgnoreSet',
			'notNullInIgnoreSet',
			'globalInIgnoreSet',
			'globalNotInIgnoreSet',
			'globalNullInIgnoreSet',
			'globalNotNullInIgnoreSet',
		],
		setAt: 1,
	},
	{ names: ['count'], ignoresCase: true, ignoresAsterisk: true },
	{ names: ['exists'], ignoresCase: true, countsRows: true },
	{ names: ['arrayJoin'], multipliesRows: true },
	{ names: ['unnest'], ignoresCase: true, multipliesRows: true },
	{ names: ['timeAttribute', 'rowTime', 'windowStart', 'windowEnd'], isStreamTime: true },
	{ names: ['untuple'], hasManyColumns: true },
	{
		names: [
			'arrayAll',
			'arrayAvg',
			'arrayBottomK',
			'arrayCompact',
			'arrayCount',
			'arrayCumSum',
			'arrayCumSumNonNegative',
			'arrayDifference',
			'arrayExists',
			'arrayFill',
			'arrayFilter',
			'arrayFirst*',
			'arrayFold',
			'arrayLast*',
			'arrayMap',
			'arrayMax*',
			'arrayMin*',
			'arrayPack*',
			'arrayPartial*',
			'arrayProduct',
			'arrayReverseFill',
			'arrayReverseSort',
			'arrayReverseSplit',
			'arraySort',
			'arraySplit',
			'arraySum',
			'arrayTopK',
			'mapAll',
			'mapApply',
			'mapExists',
			'mapFilter',
			'mapPartial*',
			'mapReverseSort',
			'mapSort',
		],
		takesLambda: true,
	},
	{ names: ['file', 'catboostEvaluate'], reach: 'file' },
	{ names: ['ai*'], reach: 'ai-service' },
	{ names: ['generateSerialID'], reach: 'counter' },
];

export function findFunctionRule(name: string): FunctionRule | null {
	return functionRules.find((rule) => rule.names.some((pattern) => matches(rule, pattern, name))) ?? null;
}

export function readCall(call: FunctionCall): CallReading {
	const rule: FunctionRule | null = findFunctionRule(call.name);
	const args: readonly Expression[] = call.arguments ?? [];
	const tableName: Expression | null = findNameArgument(call, rule?.table ?? null);
	const set: Identifier | null = findSet(args, rule);
	const counted: Expression | undefined = rule?.countsRows ? args[0] : undefined;
	const isValue = (argument: Expression): boolean =>
		!(rule?.ignoresAsterisk && argument.kind === 'columns') &&
		!(argument === tableName && argument.kind === 'identifier') &&
		argument !== set;

	return {
		values: args.filter(isValue),
		tableName,
		tableColumns: rule?.columnsAt === undefined ? null : readStrings(args[rule.columnsAt]),
		set,
		countedQuery: counted?.kind === 'subquery' ? counted.query : null,
		multipliesRows: rule?.multipliesRows ?? false,
		isStreamTime: rule?.isStreamTime === true && call.arguments?.length === 0,
		hasManyColumns: rule?.hasManyColumns ?? false,
	};
}

function matches({ ignoresCase }: FunctionRule, pattern: string, name: string): boolean {
	if (pattern.endsWith('*')) {
		return name.startsWith(pattern.slice(0, -1));
	}

	return name === pattern || (ignoresCase === true && name.toLowerCase() === pattern);
}

function findSet(args: readonly Expression[], rule: FunctionRule | null): Identifier | null {
	const set: Expression | undefined = rule?.setAt !== undefined && args.length === 2 ? args[rule.setAt] : undefined;

	return set?.kind === 'identifier' && set.parts.length <= 2 ? set : null;
}
