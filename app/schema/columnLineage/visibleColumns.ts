/**
 * Which columns of a table a `*` or a pattern can see:
 *
 *   *                  not MATERIALIZED, ALIAS and EPHEMERAL ones
 *   COLUMNS('.')       all except EPHEMERAL, and ALIAS columns come last. `* LIKE '%'` is the same
 */
import type { CatalogColumn } from './types';

type WithKind = Pick<CatalogColumn, 'computedKind'>;

export function listAsteriskColumns<T extends WithKind>(columns: readonly T[]): T[] {
	return columns.filter(({ computedKind }) => computedKind === null);
}

export function listPatternColumns<T extends WithKind>(columns: readonly T[]): T[] {
	return [
		...columns.filter(({ computedKind }) => computedKind === null || computedKind === 'MATERIALIZED'),
		...columns.filter(({ computedKind }) => computedKind === 'ALIAS'),
	];
}
