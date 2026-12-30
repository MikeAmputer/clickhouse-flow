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
 * Each kind has its own setting in `sandboxConfig`. All of them are off by default. What a setting allows is still
 * reported, with `isAllowed`, so that the panel can warn about it.
 */
import type { SandboxConfig } from '@/app/config';
import { contains, findCalls, findExpressionNames, type NameUse } from '@/app/schema/names';
import {
	parseCreateFunction,
	readName,
	textOf,
	walkExpressions,
	type Expression,
	type Parsed,
} from '@/app/schema/parser';
import { isLambda, listLambdaArguments, type LambdaCall } from '@/app/schema/rules/expressions';
import { findFunctionRule, type FunctionReach } from '@/app/schema/rules/functions';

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

export type FindOutsideUses = (name: string) => OutsideUse[];

type Reach = {
	reason: string;
	setting: keyof SandboxPermissions;
};

const readingTableFunctions: ReadonlySet<string> = new Set(['dictionary', 'view']);

export const systemDatabaseRegex = /^(?:system|information_schema)\./i;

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
	return readingTableFunctions.has(name) || (findFunctionRule(name)?.generatesRows ?? false);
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

	const findReaches = (name: string, callers: readonly string[]): Reach[] => {
		const found: CustomFunction | undefined = custom.get(name);

		if (found?.origin === 'SQLUserDefined') {
			return callers.includes(name) ? [] : findSqlReaches(found, [...callers, name]);
		}

		if (found) {
			return [found.origin === 'WasmUserDefined' ? webAssembly : executable];
		}

		const reach: FunctionReach | undefined = findFunctionRule(name)?.reach;

		return reach ? [functionReaches[reach]] : [];
	};

	const findSqlReaches = ({ createCommand }: CustomFunction, callers: readonly string[]): Reach[] => {
		const parsed: Parsed<Expression> | null = parseCreateFunction(createCommand);
		const setting = 'allowUnsafeSqlFunctions';

		if (!parsed || parsed.unreadable.length > 0) {
			return [{ reason: 'has a text that ch-flow cannot read', setting }];
		}

		const outside: string[] = listOutsideNames(createCommand, parsed.value);
		const called: Set<string> = new Set(findCalls([parsed.value]).map(({ name }) => name));

		const reads: Reach[] =
			outside.length > 0
				? [{ reason: `always reads the real data of ${outside.join(', ')}, even if the sandbox has a copy`, setting }]
				: [];

		return [
			...reads,
			...Array.from(called).flatMap((name) =>
				findReaches(name, callers).map((reach) => ({ ...reach, reason: `calls ${name}(), which ${reach.reason}` })),
			),
		];
	};

	return (name) =>
		findReaches(name, []).map((reach) =>
			describeOutsideUse({ ...reach, reason: `calls the function ${name}(), which ${reach.reason}` }, permissions),
		);
}

function listOutsideNames(sql: string, expression: Expression): string[] {
	const lambdas: LambdaCall[] = [];

	walkExpressions([expression], {
		visitExpression: (part) => {
			if (isLambda(part)) {
				lambdas.push(part);
			}
		},
	});

	const isArgument = (use: NameUse & { kind: 'set' }): boolean =>
		lambdas.some(
			(lambda) => contains(lambda, use.node) && listLambdaArguments(lambda).includes(use.node.parts[0].text),
		);

	const isOutside = (use: NameUse): boolean => {
		switch (use.kind) {
			case 'column':
				return false;
			case 'table':
				return !use.isCommonTable && !systemDatabaseRegex.test(`${use.node.database?.text}.`);
			case 'table-function':
				return !isLocalTableFunction(use.node.name);
			case 'set':
				return !use.isCommonTable && !isArgument(use) && !systemDatabaseRegex.test(`${readName(use.node)}.`);
			default:
				return true;
		}
	};

	return [
		...new Set(
			findExpressionNames([expression])
				.filter(isOutside)
				.map((use) => (use.kind === 'table-function' ? `${use.node.name}()` : textOf(sql, use.node))),
		),
	];
}
