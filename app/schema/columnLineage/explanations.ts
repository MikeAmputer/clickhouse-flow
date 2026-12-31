/**
 * Explains the names in an expression that cannot be understood without the rest of the query.
 *
 *   SELECT item.sku FROM orders ARRAY JOIN items AS item          item     ARRAY JOIN items
 *   SELECT price * 2 AS p, p + 1                                  p        price * 2
 *   SELECT t.total FROM (SELECT sum(price) AS total ...) AS t     t.total  sum(price)
 *   SELECT rank() OVER w ... WINDOW w AS (ORDER BY price)         w        (ORDER BY price)
 *   SELECT id ... WITH FILL INTERPOLATE (id AS id + 1)            id       INTERPOLATE id + 1
 *
 * A column of a UNION has an explanation for each SELECT that computes it in its own way.
 *
 * A name in an explanation is explained after it. A name is left out if it says nothing new: a column of a table, an
 * alias that is defined inside the text already shown, or a column that a subquery passes on under the same name.
 *
 * The first argument of dictGet() is the name of a dictionary, so it is explained only if it is an alias.
 *
 * `nameUses` are the places in the expression where such names stand. An argument of a lambda is not one of them.
 */
import type { Expression, Identifier, Name, SourceRange, WindowDefinition } from '@/app/schema/parser';
import { isLambda, type LambdaCall } from '@/app/schema/rules/expressions';
import { readCall, type CallReading } from '@/app/schema/rules/functions';
import type { Environment } from './context';
import { findName, readParts, type FoundName } from './identifiers';
import { enterLambda, findNamedLambda } from './lambdas';
import type { Condition, ExplainedClause, ExplainedName, NameUse, OutputColumn } from './types';

export type ExplainedNames = Pick<Condition, 'explanations' | 'nameUses'>;

type NamedNode = Expression | WindowDefinition;

type NameTarget = {
	explanations: ExplainedName[];
	node: NamedNode | null;
	environment: Environment;
};

type NameVisitor = (range: SourceRange, target: NameTarget) => void;

export function explainNames(root: Expression, environment: Environment): ExplainedNames {
	const uses: NameUse[] = [];

	visitNames(root, environment, (range, target) => uses.push({ range, explanations: explainTarget(target) }));

	const all: ExplainedName[] = mergeExplanations(uses.flatMap(({ explanations }) => explanations));
	const shown: SourceRange[] = [root, ...all.map(({ range }) => range)];
	const isNew = ({ range }: ExplainedName): boolean => !shown.some((outer) => isInside(range, outer));

	return {
		explanations: all.filter(isNew),
		nameUses: uses
			.map(({ range, explanations }) => ({ range, explanations: explanations.filter(isNew) }))
			.filter(({ explanations }) => explanations.length > 0)
			.sort((left, right) => left.range.start - right.range.start),
	};
}

export function explainColumn(name: string, { expressions, explanations }: OutputColumn): ExplainedName[] {
	return [
		...expressions
			.filter(({ expression }) => !isSameName(expression, name))
			.map(({ expression }) => ({ name, range: expression, clause: null })),
		...explanations,
	];
}

export function mergeExplanations(explanations: readonly ExplainedName[]): ExplainedName[] {
	return [...new Map(explanations.map((explained) => [keyOf(explained), explained])).values()];
}

function explainTarget(target: NameTarget): ExplainedName[] {
	const found: Map<string, ExplainedName> = new Map();

	const follow = ({ explanations, node, environment }: NameTarget): void => {
		const added: ExplainedName[] = explanations.filter((explained) => !found.has(keyOf(explained)));

		added.forEach((explained) => found.set(keyOf(explained), explained));

		if (node && (explanations.length === 0 || added.length > 0)) {
			visitNames(node, environment, (_, next) => follow(next));
		}
	};

	follow(target);

	return [...found.values()];
}

function visitNames(node: NamedNode, outer: Environment, onName: NameVisitor): void {
	const visitAll = (nodes: readonly NamedNode[], environment: Environment): void =>
		nodes.forEach((item) => visitNames(item, environment, onName));

	const visitWindow = (window: WindowDefinition | Name | null, environment: Environment): void => {
		if (window && 'kind' in window) {
			return visitNames(window, environment, onName);
		}

		const definition: WindowDefinition | undefined = window ? environment.scope.windows.get(window.text) : undefined;

		if (window && definition) {
			onName(window, {
				explanations: [{ name: window.text, range: definition, clause: null }],
				node: definition,
				environment,
			});
		}
	};

	if (node.kind === 'window') {
		visitWindow(node.parent, outer);

		return visitAll(node.expressions, outer);
	}

	const environment: Environment = node.alias ? { ...outer, resolving: new Set([...outer.resolving, node]) } : outer;

	switch (node.kind) {
		case 'identifier':
			return visitIdentifier(node, environment, onName);
		case 'cast':
			return visitNames(node.value, environment, onName);
		case 'unreadable':
			return visitAll(node.parts, environment);
		case 'function': {
			if (isLambda(node)) {
				return visitNames(node.arguments[1], enterLambda(node, environment), onName);
			}

			const { tableName, values, set }: CallReading = readCall(node);
			const lambda: LambdaCall | null = findNamedLambda(node.name, environment);

			if (tableName?.kind === 'identifier' && findName(tableName, environment)?.kind === 'alias') {
				visitIdentifier(tableName, environment, onName);
			}

			if (lambda) {
				onName(node.nameRange, {
					explanations: [{ name: node.name, range: lambda, clause: null }],
					node: lambda,
					environment,
				});
			}

			visitAll(
				[...(node.parameters ?? []), ...values, ...(set ? [set] : []), ...(node.filter ? [node.filter] : [])],
				environment,
			);

			return visitWindow(node.window, environment);
		}
	}
}

function visitIdentifier(identifier: Identifier, environment: Environment, onName: NameVisitor): void {
	const found: FoundName | null = findName(identifier, environment);

	if (found?.kind === 'alias') {
		const { name, expression, environment: inner }: typeof found = found;
		const clause: ExplainedClause | null = inner.scope.arrayJoined.has(expression) ? 'ARRAY JOIN' : null;

		onName(findUsedRange(identifier, name), {
			explanations: isSameName(expression, name) ? [] : [{ name, range: expression, clause }],
			node: expression,
			environment: inner,
		});
	} else if (found?.kind === 'columns' && found.columns.length > 0) {
		onName(findUsedRange(identifier, found.columns[0].name), {
			explanations: found.columns.flatMap(({ name, column }) => explainColumn(name, column)),
			node: null,
			environment,
		});
	}
}

function findUsedRange({ start, end, parts }: Identifier, name: string): SourceRange {
	const last: Name | undefined = parts.find(
		(_, index) =>
			parts
				.slice(0, index + 1)
				.map(({ text }) => text)
				.join('.') === name,
	);

	return { start, end: last?.end ?? end };
}

function keyOf({ name, range }: ExplainedName): string {
	return JSON.stringify([name, range.start]);
}

function isSameName(expression: Expression, name: string): boolean {
	return expression.kind === 'identifier' && readParts(expression).at(-1) === name.split('.').at(-1);
}

function isInside(inner: SourceRange, outer: SourceRange): boolean {
	return inner.start >= outer.start && inner.end <= outer.end && inner.end - inner.start < outer.end - outer.start;
}
