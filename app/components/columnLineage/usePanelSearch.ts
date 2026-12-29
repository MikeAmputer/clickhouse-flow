/**
 * Finds text in the list of the panel, in elements marked with `data-searchable`.
 *
 * Matches are ranges of the page, shown with the CSS Custom Highlight API. The page itself does not change, so an
 * export has no traces of the search. A match can cover several elements, such as `orders.amount`.
 */
import { useEffect, useState, type RefObject } from 'react';
import { normalizeQuery } from '@/app/canvas/search';

export type PanelSearch = {
	query: string;
	matchCount: number;
	activeIndex: number;
	changeQuery: (query: string) => void;
	step: (delta: number) => void;
};

type TextPiece = {
	node: Text;
	start: number;
};

const matchHighlight = 'ch-lineage-match';
const activeMatchHighlight = 'ch-lineage-active-match';
const stickyHeadingHeight = 30;

export function usePanelSearch(listRef: RefObject<HTMLElement | null>): PanelSearch {
	const [query, setQuery] = useState('');
	const [matches, setMatches] = useState<Range[]>([]);
	const [activeIndex, setActiveIndex] = useState(0);

	useEffect(() => {
		if (typeof Highlight === 'undefined' || matches.length === 0) {
			return;
		}

		const active = new Highlight(matches[activeIndex]);
		active.priority = 1;

		CSS.highlights.set(matchHighlight, new Highlight(...matches));
		CSS.highlights.set(activeMatchHighlight, active);

		return () => {
			CSS.highlights.delete(matchHighlight);
			CSS.highlights.delete(activeMatchHighlight);
		};
	}, [matches, activeIndex]);

	const showMatch = (found: Range[], index: number): void => {
		setActiveIndex(index);

		if (listRef.current && found[index]) {
			scrollTo(listRef.current, found[index]);
		}
	};

	const changeQuery = (nextQuery: string): void => {
		const found: Range[] = listRef.current ? findRanges(listRef.current, normalizeQuery(nextQuery)) : [];

		setQuery(nextQuery);
		setMatches(found);
		showMatch(found, 0);
	};

	const step = (delta: number): void => {
		if (matches.length > 0) {
			showMatch(matches, (activeIndex + delta + matches.length) % matches.length);
		}
	};

	return { query, matchCount: matches.length, activeIndex, changeQuery, step };
}

function findRanges(list: HTMLElement, needle: string): Range[] {
	if (needle === '') {
		return [];
	}

	return [...list.querySelectorAll('[data-searchable]')].flatMap((element) => {
		const pieces: TextPiece[] = listPieces(element);
		const text: string = (element.textContent ?? '').toLowerCase();
		const ranges: Range[] = [];

		for (let start = text.indexOf(needle); start !== -1; start = text.indexOf(needle, start + needle.length)) {
			const end: number = start + needle.length;
			const first: TextPiece | undefined = pieces.findLast((piece) => piece.start <= start);
			const last: TextPiece | undefined = pieces.findLast((piece) => piece.start < end);

			if (first && last) {
				const range = document.createRange();
				range.setStart(first.node, start - first.start);
				range.setEnd(last.node, end - last.start);
				ranges.push(range);
			}
		}

		return ranges;
	});
}

function listPieces(element: Element): TextPiece[] {
	const walker: TreeWalker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
	const pieces: TextPiece[] = [];
	let start = 0;

	while (walker.nextNode()) {
		const node = walker.currentNode as Text;
		pieces.push({ node, start });
		start += node.length;
	}

	return pieces;
}

function scrollTo(list: HTMLElement, match: Range): void {
	const { top, bottom }: DOMRect = list.getBoundingClientRect();
	const place: DOMRect = match.getBoundingClientRect();

	if (place.top < top + stickyHeadingHeight || place.bottom > bottom) {
		list.scrollTop += (place.top + place.bottom - top - bottom) / 2;
	}
}
