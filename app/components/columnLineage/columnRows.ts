import { useCallback, useSyncExternalStore } from 'react';
import type { ColumnRef } from '@/app/schema/columnLineage';

const headerCenter = 17;

export const findNode = (table: string): Element | null =>
	document.querySelector(`.react-flow__node[data-id="${CSS.escape(table)}"]`);

export const findColumnRow = (table: string, column: string | null): Element | null =>
	column === null ? null : (findNode(table)?.querySelector(`[data-column="${CSS.escape(column)}"]`) ?? null);

export function findClickedColumn(target: EventTarget, table: string): ColumnRef | null {
	const column: string | null =
		target instanceof Element ? (target.closest('[data-column]')?.getAttribute('data-column') ?? null) : null;

	return column === null ? null : { table, column };
}

export function measureOffset(table: string, column: string | null, height: number): number {
	const node: Element | null = findNode(table);
	const group: Element | null = findColumnRow(table, column);
	const row: Element | null = group?.querySelector('.ch-column') ?? group;

	if (!node || !row) {
		return headerCenter;
	}

	const outer: DOMRect = node.getBoundingClientRect();
	const inner: DOMRect = row.getBoundingClientRect();

	return outer.height > 0
		? Math.round(((inner.top + inner.height / 2 - outer.top) / outer.height) * height)
		: headerCenter;
}

export function useColumnOffset(table: string, column: string | null, height: number): number {
	const subscribe = useCallback(
		(onChange: () => void): (() => void) => {
			const node: Element | null = findNode(table);

			if (!node) {
				return () => {};
			}

			const resizes = new ResizeObserver(onChange);
			const mutations = new MutationObserver(onChange);

			resizes.observe(node);
			mutations.observe(node, { childList: true, subtree: true });

			return () => {
				resizes.disconnect();
				mutations.disconnect();
			};
		},
		[table],
	);

	return useSyncExternalStore(subscribe, () => measureOffset(table, column, height));
}
