import type { ColumnSource, Transform } from './types';

const strengths: Record<Transform, number> = { copy: 0, derive: 1, aggregate: 2 };

export function strengthen(sources: readonly ColumnSource[], transform: Transform): ColumnSource[] {
	return mergeSources(
		sources.map((source) => (strengths[source.transform] >= strengths[transform] ? source : { ...source, transform })),
	);
}

export function mergeSources(sources: readonly ColumnSource[]): ColumnSource[] {
	const merged: Map<string, ColumnSource> = new Map();

	sources.forEach((source) => {
		const key: string = JSON.stringify([source.table, source.column]);
		const known: ColumnSource | undefined = merged.get(key);

		if (!known || strengths[source.transform] > strengths[known.transform]) {
			merged.set(key, source);
		}
	});

	return [...merged.values()];
}
