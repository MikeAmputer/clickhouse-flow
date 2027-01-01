/**
 * Turns FROM and JOIN into relations with known columns, and expands `*` over them.
 *
 * All columns are counted as steps before `*` builds anything. If this is over the limit, it returns no columns. Otherwise
 * a chain of `SELECT * FROM q AS a JOIN q AS b` would double the work after the limit too.
 *
 * `*` of a JOIN with USING returns the shared columns first. USING (id AS customer) joins `id` of the left side with
 * `customer` of the right side, and the shared column is `id`.
 *
 * The name of a table function in the result looks like `s3()`. Its columns are known if its arguments say so, see
 * rules/functionColumns.ts. The columns of numbers(10) have no source, because it reads nothing.
 *
 * Only a subquery or a name from WITH takes new names for its columns: (SELECT id FROM t) AS s(a). ClickHouse ignores such
 * a list after a table or a function.
 *
 * dictionary('shop.countries') is the same as the dictionary itself, and loop(shop.orders) the same as the table. loop also
 * takes another function: loop(view(SELECT ...)). After viewIfPermitted(SELECT ... ELSE merge(...)), a column may come from
 * both parts.
 *
 * The arguments of a function are constants, see constants.ts. They decide which rows it returns, so what they read is an
 * influence: FROM numbers((SELECT max(id) FROM shop.orders)). The same rule is used for values() and format(), although
 * their arguments are the rows themselves.
 *
 * As in SchemaModel, remote and cluster are not linked to the table in their arguments, because it may be on another
 * server. The same goes for remote('host', view(SELECT ...)).
 */
import {
	textOf,
	type Expression,
	type FunctionCall,
	type Name,
	type TableElement,
	type TableName,
} from '@/app/schema/parser';
import type { ArgumentUse } from '@/app/schema/names';
import { readCall, readTableFunction, readViewCall, type TableFunctionReading } from '@/app/schema/rules/functions';
import { resolveArgument } from '@/app/schema/references';
import { findCommonTable } from './commonTables';
import { createConstantEnvironment } from './constants';
import { evaluateAll } from './expressions';
import {
	addGap,
	closeScope,
	createEnvironment,
	findArgumentUse,
	takeSteps,
	type Context,
	type Environment,
	type JoinedRelation,
	type JoinSide,
	type Relation,
	type RelationColumn,
	type Scope,
	type SharedName,
} from './context';
import { explainColumn, explainNames } from './explanations';
import { findInRelation, findShared, readParts, shortenName, type FoundColumns } from './identifiers';
import { addCondition, addInfluences } from './influences';
import { resolveQuery } from './queries';
import { createSource, mergeSources, strengthen } from './sources';
import type { CatalogColumn, ColumnSource, Condition, NameDatabases, OutputColumn } from './types';
import { listAsteriskColumns, readComputedKind } from './visibleColumns';

export type MatchedColumn = OutputColumn & { originalName: string };

export type ListColumns = (columns: readonly RelationColumn[]) => RelationColumn[];

type ExpandedColumn = {
	column: OutputColumn;
	owner: Relation | null;
};

type SourceElement = Extract<TableElement, { kind: 'source' }>;

export function addRelations(context: Context, scope: Scope, tables: readonly TableElement[]): void {
	tables.forEach((element) => {
		if (element.kind === 'array-join') {
			element.expressions.forEach((expression) => scope.arrayJoined.add(expression));
			element.expressions.forEach((expression) =>
				addCondition(context, expression, 'multiply', 'ARRAY JOIN', createEnvironment(scope)),
			);
		} else if (element.source.kind === 'tables') {
			addRelations(context, scope, element.source.tables);
			addConditions(context, scope, element);
		} else {
			addRelation(context, scope, element);
		}
	});
}

export function createTableRelation(context: Context, table: string, alias: string | null): Relation {
	const columns: readonly CatalogColumn[] | null = context.catalog(table);

	if (!columns) {
		addGap(context, 'missing-table', table);
	}

	const name: string = table.slice(table.indexOf('.') + 1);

	return {
		names: [alias ?? name],
		qualifiers: alias ? [alias] : [table.slice(0, table.indexOf('.')), name],
		table,
		columns: (columns ?? []).map(({ name, computedKind }) => ({
			name,
			isNameExact: true,
			computedKind,
			sources: [{ table, column: name, transform: 'copy' }],
			expressions: [],
			explanations: [],
		})),
		hasUnknownColumns: !columns,
	};
}

export function expandAsterisk(
	context: Context,
	scope: Scope,
	listColumns: ListColumns = listAsteriskColumns,
): MatchedColumn[] {
	const count: number = scope.relations.reduce((sum, { relation: { columns } }) => sum + columns.length, 0);

	if (!takeSteps(context, count)) {
		return [];
	}

	return scope.relations
		.reduce<ExpandedColumn[]>((left, joined, index) => {
			const { relation, side, using }: JoinedRelation = joined;
			const isOwn = ({ column }: ExpandedColumn): boolean => !using.some(({ name }) => name === column.name);

			return [
				...using.flatMap(({ name, rightName }) => {
					const first: OutputColumn | undefined =
						left.find(({ column }) => column.name === name)?.column ??
						findShared(scope.relations.slice(0, index), name)?.columns[0].column;
					const second: OutputColumn | undefined = findShared([joined], rightName)?.columns[0].column;
					const column: OutputColumn | undefined = mergeShared(first, second, side);

					return column ? [{ column, owner: null }] : [];
				}),
				...left.filter(isOwn),
				...listColumns(relation.columns)
					.map((column) => ({ column, owner: relation }))
					.filter(isOwn),
			];
		}, [])
		.map(({ column, owner }) =>
			owner ? nameInAsterisk(scope, owner, column) : { ...column, originalName: column.name },
		);
}

export function expandRelation(
	context: Context,
	scope: Scope,
	relation: Relation,
	listColumns: ListColumns = listAsteriskColumns,
): MatchedColumn[] {
	return takeSteps(context, relation.columns.length)
		? listColumns(relation.columns).map((column) => nameInAsterisk(scope, relation, column))
		: [];
}

function nameInAsterisk(scope: Scope, relation: Relation, column: OutputColumn): MatchedColumn {
	return {
		...column,
		name: shortenName(scope, relation, [...relation.qualifiers, column.name]),
		originalName: column.name,
	};
}

function mergeShared(
	left: OutputColumn | undefined,
	right: OutputColumn | undefined,
	side: JoinSide,
): OutputColumn | undefined {
	if (!left || !right) {
		return left ?? right;
	}

	switch (side) {
		case 'left':
			return left;
		case 'right':
			return right;
		case 'full':
			return {
				...left,
				sources: strengthen([...left.sources, ...right.sources], 'derive'),
				expressions: [],
				explanations: [left, right].flatMap((column) => explainColumn(column.name, column)),
			};
	}
}

function addRelation(context: Context, scope: Scope, element: SourceElement): void {
	const { joinModifiers, isUsing, conditions }: SourceElement = element;
	const relation: Relation = createRelation(context, element, scope);

	context.relations.set(element.start, relation);

	const using: SharedName[] = joinModifiers.includes('NATURAL')
		? relation.columns
				.filter(({ name }) => scope.relations.some((left) => hasColumn(left, name)))
				.map(({ name }) => ({ name, rightName: name }))
		: isUsing
			? conditions.flatMap(readSharedName)
			: [];

	scope.relations.push({ relation, side: readSide(joinModifiers), using });

	if (using.length > 0) {
		using.forEach(({ name, rightName }) => {
			const condition: Condition = {
				clause: isUsing ? 'USING' : 'NATURAL JOIN',
				range: conditions.find((expression) => readSharedName(expression)[0]?.name === name) ?? null,
				explanations: [],
				nameUses: [],
			};

			const others: JoinedRelation[] = scope.relations.slice(0, -1);
			const known: FoundColumns[] = others.flatMap((joined) => findInRelation(joined.relation, [name]) ?? []);

			[
				...(known.length > 0 ? known : [findShared(others, name)]),
				findShared(scope.relations.slice(-1), rightName),
			].forEach((found) => addInfluences(context, found?.sources ?? [], 'join', condition));
		});
	} else {
		addConditions(context, scope, element);
	}
}

function hasColumn({ relation }: JoinedRelation, name: string): boolean {
	return relation.columns.some((column) => column.name === name);
}

function readSharedName(expression: Expression): SharedName[] {
	if (expression.kind !== 'identifier') {
		return [];
	}

	const name: string = readParts(expression).join('.');

	return [{ name, rightName: expression.alias?.text ?? name }];
}

function readSide(joinModifiers: readonly string[]): JoinSide {
	return joinModifiers.includes('FULL') ? 'full' : joinModifiers.includes('RIGHT') ? 'right' : 'left';
}

function addConditions(context: Context, scope: Scope, { conditions }: SourceElement): void {
	conditions.forEach((condition) => {
		addCondition(context, condition, 'join', 'ON', createEnvironment(scope));
	});
}

function createRelation(context: Context, element: SourceElement, scope: Scope): Relation {
	const { source, columnNames, joinModifiers }: SourceElement = element;
	const alias: string | null = element.alias?.text ?? null;

	switch (source.kind) {
		case 'subquery': {
			const outside: Scope = joinModifiers.includes('LATERAL') ? scope : closeScope(scope);

			return createQueryRelation(resolveQuery(context, source.query, outside), alias, columnNames);
		}
		case 'table':
			return createNamedRelation(context, source, alias, columnNames, scope);
		case 'function':
			return createFunctionRelation(context, source, alias, scope);
		default:
			addGap(context, 'unreadable', textOf(context.sql, source));

			return createUnknownRelation(alias, null);
	}
}

function createQueryRelation(
	columns: readonly OutputColumn[],
	alias: string | null,
	columnNames: readonly Name[],
	commonTable: string | null = null,
): Relation {
	const names: string[] = [alias, commonTable].filter((name) => name !== null);

	return {
		names,
		qualifiers: names.slice(0, 1),
		table: null,
		columns: columns.map((column, index): RelationColumn => ({
			...column,
			name: columnNames[index]?.text ?? column.name,
			isNameExact: column.isNameExact || columnNames[index] !== undefined,
			computedKind: null,
		})),
		hasUnknownColumns: false,
	};
}

function createNamedRelation(
	context: Context,
	{ database, table: { text: name }, isString }: TableName,
	alias: string | null,
	columnNames: readonly Name[],
	scope: Scope,
): Relation {
	const common: OutputColumn[] | null = database || isString ? null : findCommonTable(context, name, closeScope(scope));

	if (common) {
		return createQueryRelation(common, alias, columnNames, name);
	}

	const owner: string | null = database?.text ?? context.databases.table;

	return createTableRelation(context, owner ? `${owner}.${name}` : name, alias);
}

function createFunctionRelation(context: Context, call: FunctionCall, alias: string | null, scope: Scope): Relation {
	const { columns, generatesRows, returnedQuery, returnedTable, returnedCall }: TableFunctionReading =
		readTableFunction(call);

	addArguments(context, call, scope);

	if (returnedQuery) {
		const relation: Relation = createQueryRelation(resolveQuery(context, returnedQuery, closeScope(scope)), alias, []);

		return returnedCall
			? addOtherSources(relation, createFunctionRelation(context, returnedCall, null, scope))
			: relation;
	}

	if (returnedCall) {
		return createFunctionRelation(context, returnedCall, alias, scope);
	}

	const use: ArgumentUse | null = findArgumentUse(context, returnedTable ?? readCall(call).tableName);
	const { dictionary: database }: NameDatabases = context.databases;

	if ((use?.kind === 'dictionary-table' || use?.kind === 'function-table') && database) {
		return createTableRelation(context, resolveArgument(use.node, database), alias);
	}

	const view: TableName | null = readViewCall(call);
	const viewName: string | null = view && `${view.database?.text ?? database}.${view.table.text}`;

	if (viewName && (view?.database || context.catalog(viewName))) {
		return createTableRelation(context, viewName, alias);
	}

	const relation: Relation = createUnknownRelation(alias, columns && generatesRows ? null : call);

	return columns
		? {
				...relation,
				columns: columns.map(({ name, defaultKind }) => ({
					name,
					isNameExact: true,
					computedKind: readComputedKind(defaultKind),
					sources: [createSource(relation, name)].filter((source) => source !== null),
					expressions: [],
					explanations: [],
				})),
				hasUnknownColumns: false,
			}
		: relation;
}

function addArguments(context: Context, call: FunctionCall, scope: Scope): void {
	const environment: Environment = createConstantEnvironment(scope);
	const sources: ColumnSource[] = evaluateAll(context, readTableFunction(call).constants, environment);

	if (sources.length > 0) {
		addInfluences(context, sources, 'filter', {
			clause: 'FROM',
			range: { start: call.start, end: call.end },
			...explainNames(call, environment),
		});
	}
}

function addOtherSources(relation: Relation, other: Relation): Relation {
	return {
		...relation,
		columns: relation.columns.map((column) => ({
			...column,
			sources: mergeSources([
				...column.sources,
				...(findShared([{ relation: other, side: 'left', using: [] }], column.name)?.sources ?? []),
			]),
		})),
	};
}

function createUnknownRelation(alias: string | null, call: FunctionCall | null): Relation {
	const names: string[] = alias ? [alias] : [];

	return {
		names,
		qualifiers: names,
		table: call && `${call.name}()`,
		...(call && { call }),
		columns: [],
		hasUnknownColumns: true,
	};
}
