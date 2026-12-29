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
 * Each kind has its own setting in `sandboxConfig`. All of them are off by default.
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

export type FindFunctionProblem = (name: string) => string | null;

type Refusal = {
	reason: string;
	setting: keyof SandboxPermissions;
};

export const localTableFunctions: ReadonlySet<string> = new Set([
	'dictionary',
	'format',
	'generateRandom',
	'generateSeries',
	'generate_series',
	'null',
	'numbers',
	'numbers_mt',
	'values',
	'view',
	'zeros',
	'zeros_mt',
]);

export const systemDatabaseRegex = /^(?:system|information_schema)\./i;

const reachRefusals: Readonly<Record<FunctionReach, Refusal>> = {
	file: { reason: 'reads files of the server', setting: 'allowFileFunctions' },
	'ai-service': { reason: 'sends values to an outside service', setting: 'allowAiFunctions' },
	counter: { reason: 'moves a real counter of the server', setting: 'allowSerialIds' },
};

const executable: Refusal = {
	reason: 'runs a script on the server, so it can reach data outside the sandbox',
	setting: 'allowExecutableFunctions',
};

const webAssembly: Refusal = {
	reason: 'runs a WebAssembly module that ch-flow cannot read',
	setting: 'allowWebAssemblyFunctions',
};

export function describePermission(setting: keyof SandboxPermissions): string {
	return `To allow it, turn on ${setting} in sandboxConfig.`;
}

export function createFunctionCheck(
	customFunctions: readonly CustomFunction[],
	permissions: SandboxPermissions,
): FindFunctionProblem {
	const custom: Map<string, CustomFunction> = new Map(customFunctions.map((found) => [found.name, found]));

	const findRefusal = (name: string, callers: readonly string[]): Refusal | null => {
		const found: CustomFunction | undefined = custom.get(name);

		if (found?.origin === 'SQLUserDefined') {
			return callers.includes(name) ? null : findSqlRefusal(found, [...callers, name]);
		}

		const reach: FunctionReach | undefined = found ? undefined : findFunctionRule(name)?.reach;
		const refusal: Refusal | null = found
			? found.origin === 'WasmUserDefined'
				? webAssembly
				: executable
			: reach
				? reachRefusals[reach]
				: null;

		return refusal && !permissions[refusal.setting] ? refusal : null;
	};

	const findSqlRefusal = ({ createCommand }: CustomFunction, callers: readonly string[]): Refusal | null => {
		const parsed: Parsed<Expression> | null = parseCreateFunction(createCommand);
		const setting = 'allowUnsafeSqlFunctions';

		if (!parsed || parsed.unreadable.length > 0) {
			return permissions[setting] ? null : { reason: 'has a text that ch-flow cannot read', setting };
		}

		const outside: string[] = permissions[setting] ? [] : listOutsideNames(createCommand, parsed.value);

		if (outside.length > 0) {
			return {
				reason: `is a function of the server that uses ${outside.join(', ')}, outside the sandbox`,
				setting,
			};
		}

		for (const { name } of findCalls([parsed.value])) {
			const refusal: Refusal | null = findRefusal(name, callers);

			if (refusal) {
				return callers.includes(name) ? refusal : { ...refusal, reason: `calls ${name}(), which ${refusal.reason}` };
			}
		}

		return null;
	};

	return (name) => {
		const refusal: Refusal | null = findRefusal(name, []);

		return refusal && `calls the function ${name}(), which ${refusal.reason}. ${describePermission(refusal.setting)}`;
	};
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
				return !localTableFunctions.has(use.node.name);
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
