/**
 * Decides if an object that calls a function may be created in the sandbox. The names of tables in a definition are not
 * enough for that, because a function can reach real data on its own:
 *
 *   file('secret.txt')         functions of ClickHouse with a `reach`, see app/schema/rules/functions.ts
 *   leakScript(id)             a script or a WebAssembly module of the server. We cannot see what it does
 *   leakDict(id)               CREATE FUNCTION leakDict AS (x) -> dictGet('priv.dict', 'v', x). We read its text
 *
 * ClickHouse replaces a SQL function with its text when it saves a view or a default. It does not do so in the QUERY and
 * WHERE of a dictionary, which are only strings.
 *
 * The text of a SQL function is never rewritten, so it always reads the real tables, even those that have a copy here. An
 * argument may also give it the name of a dictionary: (d, x) -> dictGet(d, 'v', x). So any table makes it unsafe, except
 * the system tables.
 *
 * An argument after IN is often a list, so there it depends on the call. For CREATE FUNCTION argSet AS (x, s) -> x IN s:
 *
 *   argSet(id, [1, 2])         safe
 *   argSet(id, priv.t)         the old analyzer of ClickHouse puts the name into the text and reads the table
 *   argSet(id, ids)            the same, even if ids is a column. The new analyzer never takes a name for a table here
 *
 * Only a whole name is an argument: in (x, priv) -> x IN priv.t, the old analyzer reads the table priv.t. An argument is
 * also stronger than a common table of the function with the same name. See UserDefinedSQLFunctionVisitor.cpp.
 *
 * Each kind has its own setting in `sandboxConfig`. All of them are off by default. What a setting allows is still
 * reported, with `isAllowed`, so that the panel can warn about it.
 */
import type { SandboxConfig } from '@/app/config';
import {
	findCalls,
	findExpressionNames,
	isLambdaArgument,
	listDistinctCalls,
	type CalledFunction,
	type NameUse,
} from '@/app/schema/names';
import {
	parseCreateFunction,
	readName,
	textOf,
	walkExpressions,
	type Expression,
	type Parsed,
} from '@/app/schema/parser';
import { isLambda, listLambdaArguments, type LambdaCall } from '@/app/schema/rules/expressions';
import { findFunctionRule, type FunctionReach, type FunctionRule } from '@/app/schema/rules/functions';

export type CustomFunction = {
	name: string;
	origin: string;
	createCommand: string;
};

export type SandboxPermissions = Pick<
	SandboxConfig,
	| 'allowComputedNames'
	| 'allowUnsafeSqlFunctions'
	| 'allowExecutableFunctions'
	| 'allowWebAssemblyFunctions'
	| 'allowFileFunctions'
	| 'allowAiFunctions'
	| 'allowSerialIds'
>;

export type OutsideUse = {
	text: string;
	isAllowed: boolean;
};

export type FindOutsideUses = (call: CalledFunction) => OutsideUse[];

type Reach = {
	reason: string;
	setting: keyof SandboxPermissions;
};

type SetUse = Extract<NameUse, { kind: 'set' }>;

type PassedNames = ReadonlyMap<string, string | null>;

type OutsideNames = {
	read: string[];
	passed: string[];
};

const readingTableFunctions: ReadonlySet<string> = new Set(['dictionary', 'view']);

export const systemDatabaseRegex = /^(?:system|information_schema|INFORMATION_SCHEMA)\./;

const functionReaches: Readonly<Record<FunctionReach, Reach>> = {
	file: { reason: 'reads files of the server', setting: 'allowFileFunctions' },
	'ai-service': { reason: 'sends values to an outside service', setting: 'allowAiFunctions' },
	counter: { reason: 'moves a real counter of the server', setting: 'allowSerialIds' },
};

const executable: Reach = {
	reason: 'runs a script on the server, so it can reach data outside the sandbox',
	setting: 'allowExecutableFunctions',
};

const webAssembly: Reach = {
	reason: 'runs a WebAssembly module that ch-flow cannot read',
	setting: 'allowWebAssemblyFunctions',
};

export function isLocalTableFunction(name: string): boolean {
	const rule: FunctionRule | null = findFunctionRule(name);

	return (
		readingTableFunctions.has(name) ||
		rule?.table?.kind === 'table' ||
		rule?.rowsFrom !== undefined ||
		(rule?.generatesRows ?? false)
	);
}

export function describeOutsideUse({ reason, setting }: Reach, permissions: SandboxPermissions): OutsideUse {
	const isAllowed: boolean = permissions[setting];
	const hint: string = isAllowed
		? `${setting} in sandboxConfig allows it.`
		: `To allow it, turn on ${setting} in sandboxConfig.`;

	return { text: `${reason}. ${hint}`, isAllowed };
}

export function createFunctionCheck(
	customFunctions: readonly CustomFunction[],
	permissions: SandboxPermissions,
): FindOutsideUses {
	const custom: Map<string, CustomFunction> = new Map(customFunctions.map((found) => [found.name, found]));

	const findReaches = (call: CalledFunction, callers: readonly string[]): Reach[] => {
		const { name }: CalledFunction = call;
		const found: CustomFunction | undefined = custom.get(name);

		if (found?.origin === 'SQLUserDefined') {
			return callers.includes(name) ? [] : findSqlReaches(found, call, [...callers, name]);
		}

		if (found) {
			return [found.origin === 'WasmUserDefined' ? webAssembly : executable];
		}

		const reach: FunctionReach | undefined = findFunctionRule(name)?.reach;

		return reach ? [functionReaches[reach]] : [];
	};

	const findSqlReaches = (
		{ createCommand }: CustomFunction,
		{ passedNames }: CalledFunction,
		callers: readonly string[],
	): Reach[] => {
		const parsed: Parsed<Expression> | null = parseCreateFunction(createCommand);
		const setting = 'allowUnsafeSqlFunctions';

		if (!parsed || parsed.unreadable.length > 0) {
			return [{ reason: 'has a text that ch-flow cannot read', setting }];
		}

		const { value }: Parsed<Expression> = parsed;
		const parameters: string[] = isLambda(value) ? listLambdaArguments(value) : [];
		const body: Expression = isLambda(value) ? value.arguments[1] : value;
		const passed: PassedNames = new Map(parameters.map((name, index) => [name, passedNames[index] ?? null]));
		const outside: OutsideNames = listOutsideNames(createCommand, body, passed);
		const called: CalledFunction[] = findCalls([body]).map((call) => ({
			name: call.name,
			passedNames: call.passedNames.map((name) =>
				name !== null && passed.has(name) ? (passed.get(name) ?? null) : name,
			),
		}));

		const reads: Reach[] =
			outside.read.length > 0
				? [
						{
							reason: `always reads the real data of ${outside.read.join(', ')}, even if the sandbox has a copy`,
							setting,
						},
					]
				: [];
		const mayRead: Reach[] = outside.passed.map((name) => ({
			reason: `looks for values in ${name}, so it may read the real data of a table with this name, even if the sandbox has a copy`,
			setting,
		}));

		return [
			...reads,
			...mayRead,
			...listDistinctCalls(called).flatMap((call) =>
				findReaches(call, callers).map((reach) => ({
					...reach,
					reason: `calls ${call.name}(), which ${reach.reason}`,
				})),
			),
		];
	};

	return (call) => {
		const uses: OutsideUse[] = findReaches(call, []).map((reach) =>
			describeOutsideUse({ ...reach, reason: `calls the function ${call.name}(), which ${reach.reason}` }, permissions),
		);

		return uses.filter(({ text }, index) => uses.findIndex((use) => use.text === text) === index);
	};
}

function listOutsideNames(sql: string, body: Expression, passed: PassedNames): OutsideNames {
	const lambdas: LambdaCall[] = [];

	walkExpressions([body], {
		visitExpression: (part) => {
			if (isLambda(part)) {
				lambdas.push(part);
			}
		},
	});

	const isSystemTable = (name: string): boolean => systemDatabaseRegex.test(`${name}.`);

	const isPassed = ({ node }: SetUse): boolean => !isLambdaArgument(node, lambdas) && passed.has(readName(node));

	const isRead = (use: NameUse): boolean => {
		switch (use.kind) {
			case 'column':
				return false;
			case 'table':
				return !use.isCommonTable && !isSystemTable(`${use.node.database?.text}`);
			case 'table-function':
				return !isLocalTableFunction(use.node.name);
			case 'set':
				return (
					!use.isCommonTable &&
					!isPassed(use) &&
					!isLambdaArgument(use.node, lambdas) &&
					!isSystemTable(readName(use.node))
				);
			default:
				return true;
		}
	};

	const names: NameUse[] = findExpressionNames([body]);

	return {
		read: [
			...new Set(
				names
					.filter(isRead)
					.map((use) => (use.kind === 'table-function' ? `${use.node.name}()` : textOf(sql, use.node))),
			),
		],
		passed: [
			...new Set(
				names
					.filter((use) => use.kind === 'set')
					.filter(isPassed)
					.flatMap(({ node }) => passed.get(readName(node)) ?? [])
					.filter((name) => !isSystemTable(name)),
			),
		],
	};
}
