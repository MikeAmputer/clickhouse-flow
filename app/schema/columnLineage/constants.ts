/**
 * Where the arguments of a table function or of a view with parameters are resolved.
 *
 *   numbers(assumeNotNull((SELECT max(id) FROM shop.orders)))           id of shop.orders
 *   WITH (SELECT max(id) FROM shop.orders) AS top ... numbers(top)      the same
 *   shop.recent(days = joinGet('shop.settings', 'days', 1))             days of shop.settings
 *   s3(my_collection, format = CSV)                                     nothing, and no gap
 *
 * ClickHouse accepts only constants here. So the columns of the SELECT are not visible, and a name that is not an alias
 * is not an unknown column: it means something to the function.
 */
import { createEnvironment, type Environment, type Scope } from './context';

export function createConstantEnvironment(scope: Scope): Environment {
	return { ...createEnvironment(withoutRelations(scope)), hasOnlyConstants: true };
}

function withoutRelations(scope: Scope): Scope {
	return {
		...scope,
		parent: scope.parent && withoutRelations(scope.parent),
		relations: [],
		resolved: new Map(),
	};
}
