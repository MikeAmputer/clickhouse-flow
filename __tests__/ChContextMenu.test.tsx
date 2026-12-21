import { render, screen, fireEvent, act } from '@testing-library/react';
import '@testing-library/jest-dom';
import ChContextMenu, { type ContextMenuState } from '@/app/components/ChContextMenu';
import { flowMenuActions, type MenuHandlers } from '@/app/utils/flowMenu';

const handlers: MenuHandlers = {
	showStats: jest.fn(),
	closeStats: jest.fn(),
	fitView: jest.fn(),
	toggleLock: jest.fn(),
	exportDiagram: jest.fn(),
	openSandbox: jest.fn(),
};
const onClose: jest.Mock = jest.fn();

const background: ContextMenuState = {
	x: 10,
	y: 10,
	context: {
		nodeId: null,
		tableId: null,
		statsOfTableId: null,
		selectedStatsOf: [],
		locked: false,
		selectedIds: ['db.a'],
		statsTableIds: new Set(['db.a']),
		sandboxTableIds: null,
	},
};

const table: ContextMenuState = {
	x: 10,
	y: 10,
	context: {
		nodeId: 'db.a',
		tableId: 'db.a',
		statsOfTableId: null,
		selectedStatsOf: [],
		locked: false,
		selectedIds: ['db.a', 'db.b'],
		statsTableIds: new Set(['db.a']),
		sandboxTableIds: null,
	},
};

const renderMenu = (state: ContextMenuState = background): void => {
	render(<ChContextMenu state={state} actions={flowMenuActions} handlers={handlers} onClose={onClose} />);
};

const advance = (ms: number): void => {
	act(() => {
		jest.advanceTimersByTime(ms);
	});
};

describe('ChContextMenu', () => {
	beforeEach(() => jest.clearAllMocks());

	it('lists the visible actions', () => {
		renderMenu();

		expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
			'Export as',
			'Export selected as',
			'Fit view',
			'Lock layout',
		]);
	});

	it('runs a plain action and closes the menu', () => {
		renderMenu();

		fireEvent.click(screen.getByRole('menuitem', { name: 'Fit view' }));

		expect(handlers.fitView).toHaveBeenCalledTimes(1);
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('opens the formats of an action instead of running it', () => {
		renderMenu();

		fireEvent.click(screen.getByRole('menuitem', { name: 'Export as' }));

		expect(screen.getByRole('menuitem', { name: 'PDF' })).toBeInTheDocument();
		expect(screen.getByRole('menuitem', { name: 'SVG' })).toBeInTheDocument();
		expect(handlers.exportDiagram).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();
	});

	it('runs the chosen format and closes the menu', () => {
		renderMenu();

		fireEvent.click(screen.getByRole('menuitem', { name: 'Export selected as' }));
		fireEvent.click(screen.getByRole('menuitem', { name: 'SVG' }));

		expect(handlers.exportDiagram).toHaveBeenCalledWith('SVG', ['db.a']);
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	describe('hovering', () => {
		beforeEach(() => jest.useFakeTimers());

		afterEach(() => jest.useRealTimers());

		it('opens the formats after a pause on the item, not at once', () => {
			renderMenu();

			fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Export as' }));
			advance(100);

			expect(screen.queryByRole('menuitem', { name: 'PDF' })).toBeNull();

			advance(300);

			expect(screen.getByRole('menuitem', { name: 'PDF' })).toBeInTheDocument();
			expect(onClose).not.toHaveBeenCalled();
		});

		it('does not open the formats when the pointer just passes over the item', () => {
			renderMenu();

			const item: HTMLElement = screen.getByRole('menuitem', { name: 'Export as' });

			fireEvent.mouseEnter(item);
			advance(100);
			fireEvent.mouseLeave(item);
			advance(1000);

			expect(screen.queryByRole('menuitem', { name: 'PDF' })).toBeNull();
		});

		it('keeps the formats open while the pointer moves from the item to them', () => {
			renderMenu();

			const item: HTMLElement = screen.getByRole('menuitem', { name: 'Export as' });

			fireEvent.mouseEnter(item);
			advance(400);
			fireEvent.mouseLeave(item);
			advance(1000);

			expect(screen.getByRole('menuitem', { name: 'PDF' })).toBeInTheDocument();
		});

		it('closes the formats after the pointer moves to an item without formats', () => {
			renderMenu(table);

			fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Export selected as' }));
			advance(400);

			expect(screen.getByRole('menuitem', { name: 'PDF' })).toBeInTheDocument();

			fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Show stats' }));
			advance(100);

			expect(screen.getByRole('menuitem', { name: 'PDF' })).toBeInTheDocument();

			advance(1000);

			expect(screen.queryByRole('menuitem', { name: 'PDF' })).toBeNull();
		});

		it('keeps the formats open when the pointer reaches them before they would close', () => {
			renderMenu(table);

			fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Export selected as' }));
			advance(400);
			fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Show stats' }));
			advance(100);
			fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'PDF' }).closest('.MuiPaper-root') as HTMLElement);
			advance(1000);

			expect(screen.getByRole('menuitem', { name: 'PDF' })).toBeInTheDocument();
		});

		it('runs a format picked from the hover-opened list', () => {
			renderMenu();

			fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Export as' }));
			advance(400);
			fireEvent.click(screen.getByRole('menuitem', { name: 'PDF' }));

			expect(handlers.exportDiagram).toHaveBeenCalledWith('PDF', undefined);
			expect(onClose).toHaveBeenCalledTimes(1);
		});
	});
});
