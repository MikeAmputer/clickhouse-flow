/**
 * Highlights a column row or the name of a table for a moment, after a click in the panel.
 *
 * The highlight is an animation and does not change the page, so an export never has it. A faded table is shown in
 * full until the highlight is gone. A row is colored together with its cells, because it shows through the gap between
 * them when the canvas is zoomed.
 */
import { findColumnRow, findNode } from './columnRows';
import type { LineEnd } from './traceView';

const animationId = 'ch-lineage-flash';
const flashColor = '#ff9800';
const timing: KeyframeAnimationOptions = { id: animationId, duration: 3000, easing: 'ease-out' };

const holdThenFade = (frame: Keyframe): Keyframe[] => [frame, { ...frame, offset: 0.4 }, {}];

export function flashTarget({ table, column }: LineEnd): void {
	const node: Element | null = findNode(table);
	const row: Element | null = findColumnRow(table, column)?.querySelector('.ch-column') ?? null;

	document
		.getAnimations()
		.filter(({ id }) => id === animationId)
		.forEach((animation) => animation.cancel());

	node?.querySelector('[aria-label="ch-table-container"]')?.animate(holdThenFade({ opacity: 1 }), timing);

	if (row) {
		[row, ...row.children].forEach((part) => part.animate(holdThenFade({ backgroundColor: flashColor }), timing));
	} else {
		node
			?.querySelector('[data-table-name]')
			?.animate(
				holdThenFade({ backgroundColor: flashColor, boxShadow: `0 0 0 3px ${flashColor}`, color: '#000' }),
				timing,
			);
	}
}
