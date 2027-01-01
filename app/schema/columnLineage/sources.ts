import type { FunctionCall } from '@/app/schema/parser';
import type { ColumnSource, OutsideRead, ReadColumn, Transform } from './types';

export const strengths: Record<Transform, number> = { copy: 0, derive: 1, aggregate: 2 };

export function keyOfSource({ table, column, call }: ReadColumn): string {
	return JSON.stringify([table, column, call?.start]);
}

export function createSource(
	{ table, call }: { table: string | null; call?: FunctionCall },
	column: string,
): ColumnSource | null {
	return table === null ? null : { table, column, transform: 'copy', ...(call && { call }) };
}

export function listOutsideReads(
	columns: readonly ReadColumn[],
	otherCalls: readonly FunctionCall[] = [],
): OutsideRead[] {
	const reads: Map<FunctionCall, Set<string>> = new Map(otherCalls.map((call) => [call, new Set()]));

	columns.forEach(({ call, column }) => {
		if (call) {
			reads.set(call, (reads.get(call) ?? new Set<string>()).add(column));
		}
	});

	return [...reads].map(([call, names]) => ({ call, columns: names }));
}

export function strengthen(sources: readonly ColumnSource[], transform: Transform): ColumnSource[] {
	return mergeSources(
		sources.map((source) => (strengths[source.transform] >= strengths[transform] ? source : { ...source, transform })),
	);
}

export function toChoosing(sources: readonly ColumnSource[]): ColumnSource[] {
	return sources.map((source) => ({ ...source, onlyChooses: true }));
}

export function mergeSources(sources: readonly ColumnSource[]): ColumnSource[] {
	const merged: Map<string, ColumnSource> = new Map();

	sources.forEach((source) => {
		const key: string = keyOfSource(source);
		const known: ColumnSource | undefined = merged.get(key);

		merged.set(key, known ? mergeSource(known, source) : source);
	});

	return [...merged.values()];
}

function mergeSource({ onlyChooses, ...known }: ColumnSource, source: ColumnSource): ColumnSource {
	return {
		...known,
		transform: strengths[source.transform] > strengths[known.transform] ? source.transform : known.transform,
		...(onlyChooses && source.onlyChooses && { onlyChooses }),
	};
}
