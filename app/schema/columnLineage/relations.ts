/**
 * Turns FROM and JOIN into relations with known columns, and expands `*` over them.
 *
 * `*` of a JOIN with USING returns the shared columns first.
 *
 * The columns of a table function, such as s3 or remote, are not known, and its name in the result looks like `s3()`.
 * Only dictionary('shop.countries') is the same as the dictionary itself. As in SchemaModel, remote and cluster are not
 * linked to the table in their arguments, because it may be on another server.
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
import { readCall } from '@/app/schema/rules/functions';
import { resolveArgument } from '@/app/schema/references';
import { findCommonTable } from './commonTables';
import {
	addGap,
	createEnvironment,
	findArgumentUse,
	type Context,
	type JoinedRelation,
	type JoinSide,
	type Relation,
	type RelationColumn,
	type Scope,
} from './context';
import { explainColumn } from './explanations';
import { findInRelation, readParts, shortenName } from './identifiers';
import { addCondition, addInfluences } from './influences';
import { resolveQuery } from './queries';
import { strengthen } from './sources';
import type { CatalogColumn, Condition, NameDatabases, OutputColumn } from './types';
import { listAsteriskColumns } from './visibleColumns';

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

export function expandAsterisk(scope: Scope, listColumns: ListColumns = listAsteriskColumns): MatchedColumn[] {
	return scope.relations
		.reduce<ExpandedColumn[]>((left, { relation, side, using }, index) => {
			const known: RelationColumn[] = scope.relations.slice(0, index).flatMap((joined) => joined.relation.columns);
			const isOwn = ({ column }: ExpandedColumn): boolean => !using.includes(column.name);

			return [
				...using.flatMap((name) => {
					const first: OutputColumn | undefined =
						left.find(({ column }) => column.name === name)?.column ?? findByName(known, name);
					const column: OutputColumn | undefined = mergeShared(first, findByName(relation.columns, name), side);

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
	scope: Scope,
	relation: Relation,
	listColumns: ListColumns = listAsteriskColumns,
): MatchedColumn[] {
	return listColumns(relation.columns).map((column) => nameInAsterisk(scope, relation, column));
}

function nameInAsterisk(scope: Scope, relation: Relation, column: OutputColumn): MatchedColumn {
	return {
		...column,
		name: shortenName(scope, relation, [...relation.qualifiers, column.name]),
		originalName: column.name,
	};
}

function findByName(columns: readonly OutputColumn[], name: string): OutputColumn | undefined {
	return columns.find((column) => column.name === name);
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
	const using: string[] = joinModifiers.includes('NATURAL')
		? relation.columns.map(({ name }) => name).filter((name) => scope.relations.some((left) => hasColumn(left, name)))
		: isUsing
			? conditions.flatMap(readUsingName)
			: [];

	scope.relations.push({ relation, side: readSide(joinModifiers), using });

	if (using.length > 0) {
		using.forEach((name) => {
			const condition: Condition = {
				clause: isUsing ? 'USING' : 'NATURAL JOIN',
				range: conditions.find((expression) => readUsingName(expression).includes(name)) ?? null,
				explanations: [],
				nameUses: [],
			};

			scope.relations.forEach((joined) => {
				addInfluences(context, findInRelation(joined.relation, [name])?.sources ?? [], 'join', condition);
			});
		});
	} else {
		addConditions(context, scope, element);
	}
}

function hasColumn({ relation }: JoinedRelation, name: string): boolean {
	return relation.columns.some((column) => column.name === name);
}

function readUsingName(expression: Expression): string[] {
	return expression.kind === 'identifier' ? [expression.alias?.text ?? readParts(expression).join('.')] : [];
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
	const { source, columnNames }: SourceElement = element;
	const alias: string | null = element.alias?.text ?? null;

	switch (source.kind) {
		case 'subquery':
			return createQueryRelation(resolveQuery(context, source.query, scope), alias, columnNames);
		case 'table':
			return createNamedRelation(context, source, alias, columnNames, scope);
		case 'function':
			return createFunctionRelation(context, source, alias, columnNames, scope);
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
	const common: OutputColumn[] | null = database || isString ? null : findCommonTable(context, name, scope);

	if (common) {
		return createQueryRelation(common, alias, columnNames, name);
	}

	const owner: string | null = database?.text ?? context.databases.table;

	return createTableRelation(context, owner ? `${owner}.${name}` : name, alias);
}

function createFunctionRelation(
	context: Context,
	call: FunctionCall,
	alias: string | null,
	columnNames: readonly Name[],
	scope: Scope,
): Relation {
	const first: Expression | undefined = call.arguments?.[0];

	if (first?.kind === 'subquery') {
		return createQueryRelation(resolveQuery(context, first.query, scope), alias, columnNames);
	}

	const use: ArgumentUse | null = findArgumentUse(context, readCall(call).tableName);
	const { dictionary: database }: NameDatabases = context.databases;

	return use?.kind === 'dictionary-table' && database
		? createTableRelation(context, resolveArgument(use.node, database), alias)
		: createUnknownRelation(alias, `${call.name}()`);
}

function createUnknownRelation(alias: string | null, table: string | null): Relation {
	const names: string[] = alias ? [alias] : [];

	return { names, qualifiers: names, table, columns: [], hasUnknownColumns: true };
}
