/**
 * How to read the call of a function. `functionRules` is the only list of functions that need a rule of their own. All
 * others are read like lower(name): each argument is a value.
 *
 *   table             an argument is the name of a table, see tableArguments.ts
 *   columnsAt         an argument names the columns to read from that table: 'title' or ('title', 'code')
 *   lookup            the call also reads the key of its dictionary or Join table, which it does not name, and in a hierarchy
 *                     the parent column. Each one gives the value or only chooses it: dictGetChildren() returns keys, and the
 *                     parent chooses which. `named` are the columns of columnsAt, which give the value, except in
 *                     dictGetKeys('shop.countries', 'title', name). A function that reads a dictionary and has no `lookup`
 *                     is not supported: column lineage has a gap for it
 *   setAt             an argument may be a table: in(id, shop.orders), the same as id IN shop.orders
 *   ignoresAsterisk   count(*) is the number of rows, and does not read the columns. count(DISTINCT *) does
 *   countsRows        EXISTS (SELECT ...) only asks if there are rows
 *   multipliesRows    arrayJoin(tags) returns a row for every tag
 *   isStreamTime      without arguments, it reads the column of the WATERMARK of a STREAM. We do not follow it
 *   hasManyColumns    untuple(t) is several output columns. We do not know their names
 *   isChooser         says by position which arguments only choose the value of the call, and never get into it: `paid` in
 *                     if(paid, price, 0), the key of dictGet, and the lambda in arrayFilter(x -> x > limit, prices). An
 *                     argument that is a part of a calculation is not one of them. For aggregate functions, see aggregates.ts
 *   isFunctionAt      says by position which arguments are a function: a lambda, or only a name as in arrayMap(lower, names).
 *                     Both sides of lower | trim are functions too: the parser returns `|` as __compose. The first of two
 *                     arguments of arrayPartialSort(3, prices) is the limit, and not a function
 *   columns           the columns that a table function returns, see functionColumns.ts
 *   rowsFrom          a table function that returns the rows and columns of this argument: a table or another function, as in
 *                     loop(shop.orders), loop(merge('shop', '^orders')) and viewIfPermitted(SELECT ... ELSE merge(...))
 *   returnsQuery      a table function that returns the rows of the query in its first argument: view(SELECT ...). In
 *                     url((SELECT ...)) the query only computes the address
 *   describesQuery    a table function that does not read the rows of the query in its arguments. ClickHouse saves
 *                     FROM (EXPLAIN SELECT ...) as viewExplain(..., (SELECT ...)), which only prints the plan
 *   isRemote          a table function that may read another server. A query in its arguments runs there
 *   refusesOutside    a table function that sends work to other servers. A subquery that reads it cannot use the columns of
 *                     the SELECT around it: ClickHouse refuses this
 *   generatesRows     a table function that makes its rows from its arguments, and reads nothing: numbers(10)
 *   reach             what the function uses outside of tables: files of the server, a service on the internet, a counter
 *                     in Keeper. The sandbox does not run such a function by default
 *
 * `dictGet*` stands for every name that starts with dictGet, and `dictGet*OrDefault` for those that also end so. `*Cluster`
 * stands for s3Cluster, icebergS3Cluster and the like, but not for cluster. A full name such as dictGetHierarchy wins over
 * dictGet*. Of the names with `*` the first one that matches wins, so *Cluster stands before iceberg*. Names are compared as
 * ClickHouse does: with the case, unless `ignoresCase` is true, which works only for full names.
 *
 * A query is full of functions without a rule, such as plus or sum, so the rules are sorted once by how their names are
 * compared, and `findFunctionRule` does not go through the whole list.
 *
 * `readCall` applies the rule to a call, and all features use its result. `values` are the arguments that are only values.
 * An argument that is the name of a table without quotes is not one of them, because it is never a column. `choosers` are
 * those of them that only choose the value, and `functions` those that are a function.
 *
 * `readTableFunction` does the same for a function after FROM. `constants` are the arguments that are values: the
 * limit of numbers(10), or 1 in shop.pv(min = 1). `listTableFunctions` returns it with the functions whose rows it returns.
 *
 * After FROM, a view with parameters looks like a function too: shop.pv(min = 1). `readViewCall` returns its name. It is a
 * view if all arguments have names, because a table function never has only such ones. ClickHouse 26.3 saves the name as
 * `shop.pv` in one pair of quotes, and newer versions hide the values: shop.pv(min = '[HIDDEN]').
 *
 * To support a new function, add it here. The tests of tables in arguments take their cases from this list.
 */
import type { Expression, FunctionCall, Identifier, Name, Query, TableName } from '@/app/schema/parser';
import { isAggregateChooser } from './aggregates';
import { isNamedArgument, readStrings } from './expressions';
import { readFunctionColumns, type FunctionColumn, type FunctionColumnsRule } from './functionColumns';
import { findNameArgument, type TableArgumentRule } from './tableArguments';

export { isAggregateFunction } from './aggregates';

export type FunctionReach = 'file' | 'ai-service' | 'counter';

export type FunctionRule = {
	names: readonly string[];
	ignoresCase?: boolean;
	table?: TableArgumentRule;
	columnsAt?: number;
	lookup?: LookupRule;
	setAt?: number;
	ignoresAsterisk?: boolean;
	countsRows?: boolean;
	multipliesRows?: boolean;
	isStreamTime?: boolean;
	hasManyColumns?: boolean;
	isChooser?: (position: number, count: number) => boolean;
	isFunctionAt?: (position: number, count: number) => boolean;
	columns?: FunctionColumnsRule;
	rowsFrom?: number;
	returnsQuery?: boolean;
	describesQuery?: boolean;
	isRemote?: boolean;
	refusesOutside?: boolean;
	generatesRows?: boolean;
	reach?: FunctionReach;
};

export type LookupRole = 'key' | 'parent';

export type LookupRule = Partial<Record<LookupRole | 'named', 'value' | 'chooser'>>;

export type CallReading = {
	values: Expression[];
	choosers: Expression[];
	functions: Expression[];
	tableName: Expression | null;
	tableColumns: string[] | null;
	lookup: LookupRule | null;
	set: Identifier | null;
	setQuery: Expression | null;
	countedQuery: Query | null;
	multipliesRows: boolean;
	isStreamTime: boolean;
	hasManyColumns: boolean;
};

export type TableFunctionReading = {
	columns: FunctionColumn[] | null;
	constants: Expression[];
	returnedQuery: Query | null;
	returnedTable: Expression | null;
	returnedCall: FunctionCall | null;
	refusesOutside: boolean;
	remoteQueries: Query[];
	generatesRows: boolean;
};

type NamePattern = {
	start: string;
	end: string;
	rule: FunctionRule;
};

const dictionaryName: TableArgumentRule = { kind: 'dictionary', position: 0, form: 'full-name' };

export const functionRules: readonly FunctionRule[] = [
	{
		names: ['dictIsIn', 'dictGetHierarchy', 'dictGetRoot'],
		table: dictionaryName,
		lookup: { key: 'value', parent: 'value' },
	},
	{ names: ['dictHas'], table: dictionaryName, lookup: { key: 'value' } },
	{ names: ['naiveBayesClassifier*', 'predictXGBoost'], table: dictionaryName },
	{
		names: ['dictGetChildren', 'dictGetDescendants'],
		table: dictionaryName,
		lookup: { key: 'value', parent: 'chooser' },
		isChooser: () => true,
	},
	{
		names: ['dictGetKeys'],
		table: dictionaryName,
		columnsAt: 1,
		lookup: { key: 'value', named: 'chooser' },
		isChooser: () => true,
	},
	{
		names: ['dictGet*OrDefault'],
		table: dictionaryName,
		columnsAt: 1,
		lookup: { key: 'chooser' },
		isChooser: (position, count) => position < count - 1,
	},
	{
		names: ['dictGet*'],
		table: dictionaryName,
		columnsAt: 1,
		lookup: { key: 'chooser' },
		isChooser: () => true,
	},
	{ names: ['assignCentroid'], table: { ...dictionaryName, position: 1, mayBeArray: true } },
	{
		names: ['joinGet*'],
		table: { kind: 'join-table', position: 0, form: 'full-name' },
		columnsAt: 1,
		lookup: { key: 'chooser' },
		isChooser: () => true,
	},
	{ names: ['dictionary'], table: { kind: 'dictionary-table', position: 0, form: 'full-name' } },
	{
		names: ['merge'],
		table: { kind: 'other', position: 0, form: 'separate', isPattern: true },
	},
	{ names: ['hasColumnInTable'], table: { kind: 'other', position: 0, form: 'separate' } },
	{
		names: [
			'mergeTreeIndex',
			'mergeTreeProjection',
			'mergeTreeTextIndex',
			'mergeTreeAnalyzeIndexes',
			'mergeTreeCodecBlockCounts',
		],
		table: { kind: 'table', position: 0, form: 'separate' },
	},
	{
		names: ['remote', 'remoteSecure', 'cluster', 'clusterAllReplicas'],
		table: { kind: 'other', position: 1, form: 'by-dot' },
		isRemote: true,
		refusesOutside: true,
	},
	{
		names: ['loop'],
		table: { kind: 'table', position: 0, form: 'by-count', separateAt: [2] },
		rowsFrom: 0,
	},
	{ names: ['view', 'obfuscate'], returnsQuery: true },
	{ names: ['viewIfPermitted'], returnsQuery: true, rowsFrom: 1 },
	{
		names: [
			'timeSeriesSamples',
			'timeSeriesData',
			'timeSeriesTags',
			'timeSeriesTimeRanges',
			'timeSeriesMetricFamilies',
			'timeSeriesMetrics',
		],
		table: { kind: 'table', position: 0, form: 'by-count', separateAt: [2] },
	},
	{ names: ['timeSeriesSelector'], table: { kind: 'table', position: 0, form: 'by-count', separateAt: [3, 6] } },
	{ names: ['prometheusQuery'], table: { kind: 'table', position: 0, form: 'by-count', separateAt: [4] } },
	{ names: ['prometheusQueryRange'], table: { kind: 'table', position: 0, form: 'by-count', separateAt: [6] } },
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
	{ names: ['if'], ignoresCase: true, isChooser: (position) => position === 0 },
	{ names: ['nullif'], ignoresCase: true, isChooser: (position) => position === 1 },
	{
		names: ['case', 'multiIf', 'caseWithoutExpression', 'caseWithoutExpr'],
		isChooser: (position, count) => position % 2 === 0 && position < count - 1,
	},
	{
		names: ['caseWithExpression', 'caseWithExpr'],
		isChooser: (position, count) => position === 0 || (position % 2 === 1 && position < count - 1),
	},
	{ names: ['transform'], isChooser: (position, count) => position === 1 || (position === 0 && count > 3) },
	{
		names: [
			'arrayElement',
			'arrayElementOrNull',
			'arrayExcept',
			'arrayPartialShuffle',
			'arrayRandomSample',
			'arrayRemove',
			'arrayRemoveAt',
			'arrayRotate*',
			'arraySlice',
			'array_remove',
			'mapExtractKeyLike',
			'mapExtractValueLike',
			'mapRemove',
			'slice',
		],
		isChooser: (position) => position > 0,
	},
	{ names: ['arrayResize', 'arrayShift*', 'lagInFrame', 'leadInFrame'], isChooser: (position) => position === 1 },
	{ names: ['lag', 'lead', 'nth_value'], ignoresCase: true, isChooser: (position) => position === 1 },
	{
		names: [
			'arrayFill',
			'arrayFilter',
			'arrayFirst',
			'arrayFirstOrNull',
			'arrayLast',
			'arrayLastOrNull',
			'arrayReverseFill',
			'arrayReverseSort',
			'arrayReverseSplit',
			'arraySort',
			'arraySplit',
			'mapFilter',
			'mapReverseSort',
			'mapSort',
		],
		isFunctionAt: (position, count) => position === 0 && count > 1,
		isChooser: (position, count) => position !== Math.min(count - 1, 1),
	},
	{
		names: [
			'arrayBottomK',
			'arrayPartialReverseSort',
			'arrayPartialSort',
			'arrayTopK',
			'mapPartialReverseSort',
			'mapPartialSort',
		],
		isFunctionAt: (position, count) => position === 0 && count > 2,
		isChooser: (position, count) => position !== Math.min(count - 1, 2),
	},
	{
		names: [
			'arrayAll',
			'arrayAvg',
			'arrayCompact',
			'arrayCount',
			'arrayCumSum',
			'arrayCumSumNonNegative',
			'arrayDifference',
			'arrayExists',
			'arrayFirstIndex',
			'arrayFold',
			'arrayLastIndex',
			'arrayMap',
			'arrayMax*',
			'arrayMin*',
			'arrayPack*',
			'arrayProduct',
			'arraySum',
			'mapAll',
			'mapApply',
			'mapExists',
		],
		isFunctionAt: (position, count) => position === 0 && count > 1,
	},
	{ names: ['__compose'], isFunctionAt: () => true },
	{ names: ['file'], reach: 'file', columns: { kind: 'structure', from: 1 } },
	{ names: ['catboostEvaluate'], reach: 'file' },
	{ names: ['numbers', 'numbers_mt'], columns: { kind: 'fixed', names: ['number'] }, generatesRows: true },
	{ names: ['zeros', 'zeros_mt'], columns: { kind: 'fixed', names: ['zero'] }, generatesRows: true },
	{
		names: ['generateSeries', 'generate_series'],
		columns: { kind: 'fixed', names: ['generate_series'] },
		generatesRows: true,
	},
	{
		names: ['viewExplain'],
		columns: { kind: 'fixed', names: ['explain'] },
		describesQuery: true,
		generatesRows: true,
	},
	{ names: ['primes'], columns: { kind: 'fixed', names: ['prime'] }, generatesRows: true },
	{
		names: ['values'],
		ignoresCase: true,
		columns: { kind: 'values', canHaveStructure: true },
		generatesRows: true,
	},
	{ names: ['SQLStandardValues'], columns: { kind: 'values', canHaveStructure: false }, generatesRows: true },
	{ names: ['null', 'generateRandom'], columns: { kind: 'structure', from: 0 }, generatesRows: true },
	{
		names: ['format'],
		ignoresCase: true,
		columns: { kind: 'structure', from: 1, argumentCount: 3 },
		generatesRows: true,
	},
	{ names: ['input'], columns: { kind: 'structure', from: 0 } },
	{ names: ['*Cluster'], columns: { kind: 'structure', from: 1 }, refusesOutside: true },
	{
		names: [
			'url',
			's3',
			'gcs',
			'cosn',
			'oss',
			'sftp',
			'hdfs',
			'azureBlobStorage*',
			'iceberg*',
			'deltaLake*',
			'hudi*',
			'paimon*',
			'executable',
			'redis',
			'mongodb',
			'ytsaurus',
			'hive',
		],
		columns: { kind: 'structure', from: 1 },
	},
	{ names: ['ai*'], reach: 'ai-service' },
	{ names: ['generateSerialID'], reach: 'counter' },
];

const exactRules: ReadonlyMap<string, FunctionRule> = indexRules(() => true);
const rulesIgnoringCase: ReadonlyMap<string, FunctionRule> = indexRules(({ ignoresCase }) => ignoresCase === true);
const namePatterns: readonly NamePattern[] = functionRules.flatMap((rule) =>
	rule.names
		.filter((name) => name.includes('*'))
		.map((name) => {
			const [start, end]: string[] = name.split('*');

			return { start, end, rule };
		}),
);

export function findFunctionRule(name: string): FunctionRule | null {
	return (
		exactRules.get(name) ??
		rulesIgnoringCase.get(name.toLowerCase()) ??
		namePatterns.find(({ start, end }) => name.startsWith(start) && name.endsWith(end))?.rule ??
		null
	);
}

function indexRules(isIncluded: (rule: FunctionRule) => boolean): Map<string, FunctionRule> {
	return new Map(functionRules.filter(isIncluded).flatMap((rule) => rule.names.map((name) => [name, rule])));
}

export function readCall(call: FunctionCall): CallReading {
	const rule: FunctionRule | null = findFunctionRule(call.name);
	const args: readonly Expression[] = call.arguments ?? [];
	const tableName: Expression | null = findNameArgument(call, rule?.table ?? null);
	const setArgument: Expression | null = findSet(args, rule);
	const set: Identifier | null = isSetName(setArgument) ? setArgument : null;
	const counted: Expression | undefined = rule?.countsRows ? args[0] : undefined;
	const isChooser = (position: number): boolean =>
		rule?.isChooser
			? rule.isChooser(position, args.length)
			: isAggregateChooser(call.name, position, args.length, call.parameters?.length ?? 0);
	const isValue = (argument: Expression): boolean =>
		!(rule?.ignoresAsterisk && !call.isDistinct && argument.kind === 'columns') &&
		!(argument === tableName && argument.kind === 'identifier') &&
		argument !== set;

	return {
		values: args.filter(isValue),
		choosers: args.filter((argument, position) => isValue(argument) && isChooser(position)),
		functions: args.filter((_, position) => rule?.isFunctionAt?.(position, args.length) ?? false),
		tableName,
		tableColumns: rule?.columnsAt === undefined ? null : readStrings(args[rule.columnsAt]),
		lookup: rule?.lookup ?? null,
		set,
		setQuery: setArgument?.kind === 'subquery' ? setArgument : null,
		countedQuery: counted?.kind === 'subquery' ? counted.query : null,
		multipliesRows: rule?.multipliesRows ?? false,
		isStreamTime: rule?.isStreamTime === true && call.arguments?.length === 0,
		hasManyColumns: rule?.hasManyColumns ?? false,
	};
}

export function readTableFunction(call: FunctionCall): TableFunctionReading {
	const rule: FunctionRule | null = findFunctionRule(call.name);
	const args: readonly Expression[] = call.arguments ?? [];
	const source: Expression | null = (rule?.rowsFrom !== undefined && args[rule.rowsFrom]) || null;
	const returnedCall: FunctionCall | null =
		source?.kind === 'function' && !(rule?.table && args.length > 1) ? source : null;
	const [first]: readonly Expression[] = args;
	const returned: Expression | null = rule?.returnsQuery && first?.kind === 'subquery' ? first : null;
	const isConstant = (argument: Expression): boolean =>
		argument !== returned &&
		argument !== returnedCall &&
		!((rule?.isRemote || rule?.describesQuery) && listQueries([argument]).length > 0);

	return {
		columns: rule?.columns ? readFunctionColumns(call, rule.columns) : null,
		constants: args.filter(isConstant).map(readArgumentValue),
		returnedQuery: returned?.kind === 'subquery' ? returned.query : null,
		returnedTable: returnedCall ? null : source,
		returnedCall,
		refusesOutside: rule?.refusesOutside ?? false,
		remoteQueries: rule?.isRemote ? listQueries(args) : [],
		generatesRows: rule?.generatesRows ?? false,
	};
}

export function listTableFunctions(call: FunctionCall): FunctionCall[] {
	const { returnedCall }: TableFunctionReading = readTableFunction(call);

	return returnedCall ? [call, ...listTableFunctions(returnedCall)] : [call];
}

function readArgumentValue(argument: Expression): Expression {
	return argument.kind === 'function' && isNamedArgument(argument) ? (argument.arguments?.[1] ?? argument) : argument;
}

function listQueries(args: readonly Expression[]): Query[] {
	return args.flatMap((argument) =>
		argument.kind === 'subquery'
			? [argument.query]
			: argument.kind === 'function'
				? listQueries(argument.arguments ?? [])
				: [],
	);
}

export function readViewCall({ name, nameParts, nameRange, arguments: args }: FunctionCall): TableName | null {
	const [first, ...others]: Name[] = nameParts.length === 1 ? splitName(nameParts[0]) : nameParts;
	const isView: boolean =
		first !== undefined && (args ?? []).length > 0 && (args ?? []).every(isNamedArgument) && !findFunctionRule(name);

	if (!isView) {
		return null;
	}

	const table: Name =
		others.length > 0 ? { ...others[0], text: others.map(({ text }) => text).join('.'), end: nameRange.end } : first;

	return { kind: 'table', database: others.length > 0 ? first : null, table, isString: false, ...nameRange };
}

export function hasHiddenValues({ arguments: args }: FunctionCall): boolean {
	return (args ?? []).some(
		(argument) =>
			argument.kind === 'function' &&
			(argument.arguments ?? []).some((value) => value.kind === 'string' && value.value === '[HIDDEN]'),
	);
}

function splitName(name: Name): Name[] {
	const dot: number = name.text.indexOf('.');

	return dot > 0 ? [name.text.slice(0, dot), name.text.slice(dot + 1)].map((text) => ({ ...name, text })) : [name];
}

function findSet(args: readonly Expression[], rule: FunctionRule | null): Expression | null {
	return rule?.setAt !== undefined && args.length === 2 ? args[rule.setAt] : null;
}

export function isSetName(expression: Expression | null | undefined): expression is Identifier {
	return expression?.kind === 'identifier' && expression.parts.length <= 2;
}
