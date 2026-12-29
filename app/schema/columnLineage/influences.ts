/**
 * Collects influences, each with the conditions it comes from.
 *
 *   WHERE status = 'paid' AND amount > 0    status    WHERE status = 'paid'
 *                                           amount    WHERE amount > 0
 *
 * A condition is split at AND, so that a column comes only with the part that uses it. An AND with an alias stays whole,
 * because its alias is not visible inside it.
 *
 * A recursive CTE is resolved several times. A condition in it is kept with the most explanations.
 *
 * ARRAY JOIN keeps its alias, because the next one may use it: ARRAY JOIN parcels AS parcel ARRAY JOIN parcel.items
 */
import type { Expression, SourceRange } from '@/app/schema/parser';
import type { Context, Environment } from './context';
import { explainNames } from './explanations';
import { evaluate } from './expressions';
import type { ColumnSource, Condition, InfluenceClause, InfluenceKind } from './types';

export function addCondition(
	context: Context,
	expression: Expression,
	kind: InfluenceKind,
	clause: InfluenceClause,
	environment: Environment,
): void {
	splitAnd(expression).forEach((part) => {
		const sources: ColumnSource[] = evaluate(context, part, environment);

		if (sources.length > 0) {
			addInfluences(context, sources, kind, {
				clause,
				range: findShownRange(part, clause),
				...explainNames(part, environment),
			});
		}
	});
}

export function addInfluences(
	context: Context,
	sources: readonly ColumnSource[],
	kind: InfluenceKind,
	condition: Condition,
): void {
	sources.forEach(({ table, column }) => {
		const key: string = JSON.stringify([table, column, kind]);
		const known: readonly Condition[] = context.influences.get(key)?.conditions ?? [];

		const same: Condition | undefined = known.find((other) => isSame(other, condition));

		if (!same) {
			context.influences.set(key, { table, column, kind, conditions: [...known, condition] });
		} else if (same.explanations.length < condition.explanations.length) {
			const conditions: Condition[] = known.map((other) => (other === same ? condition : other));

			context.influences.set(key, { table, column, kind, conditions });
		}
	});
}

function findShownRange({ start, end, alias }: Expression, clause: InfluenceClause): SourceRange {
	return { start, end: clause === 'ARRAY JOIN' && alias ? alias.end : end };
}

function splitAnd(expression: Expression): Expression[] {
	return expression.kind === 'function' && expression.name === 'and' && !expression.alias && expression.arguments
		? expression.arguments.flatMap(splitAnd)
		: [expression];
}

function isSame(left: Condition, right: Condition): boolean {
	return left.clause === right.clause && left.range?.start === right.range?.start;
}
