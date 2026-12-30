/**
 * Which columns of a table a `*` or a pattern can see:
 *
 *   *                  not MATERIALIZED, ALIAS and EPHEMERAL ones
 *   COLUMNS('.')       all except EPHEMERAL, and ALIAS columns come last. `* LIKE '%'` is the same
 */
import type { CatalogColumn, ComputedKind } from './types';

type WithKind = Pick<CatalogColumn, 'computedKind'>;

const computedKinds: readonly ComputedKind[] = ['MATERIALIZED', 'ALIAS', 'EPHEMERAL'];

export function readComputedKind(defaultKind: string | null): ComputedKind | null {
	return computedKinds.find((kind) => kind === defaultKind) ?? null;
}

export function listAsteriskColumns<T extends WithKind>(columns: readonly T[]): T[] {
	return columns.filter(({ computedKind }) => computedKind === null);
}

export function listPatternColumns<T extends WithKind>(columns: readonly T[]): T[] {
	return [
		...columns.filter(({ computedKind }) => computedKind === null || computedKind === 'MATERIALIZED'),
		...columns.filter(({ computedKind }) => computedKind === 'ALIAS'),
	];
}
