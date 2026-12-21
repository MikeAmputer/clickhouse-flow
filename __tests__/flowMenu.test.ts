import {
	flowMenuActions,
	resolveMenu,
	type MenuContext,
	type MenuHandlers,
	type MenuItemModel,
} from '../app/utils/flowMenu';

const handlers: MenuHandlers = {
	showStats: jest.fn(),
	closeStats: jest.fn(),
	fitView: jest.fn(),
	toggleLock: jest.fn(),
	exportDiagram: jest.fn(),
	openSandbox: jest.fn(),
};

const base: MenuContext = {
	nodeId: null,
	tableId: null,
	statsOfTableId: null,
	selectedStatsOf: [],
	locked: false,
	selectedIds: [],
	statsTableIds: new Set(['db.a', 'db.b']),
	sandboxTableIds: null,
};

function onTable(id: string): Partial<MenuContext> {
	return { nodeId: id, tableId: id };
}

function onStats(tableId: string): Partial<MenuContext> {
	return { nodeId: `stats:${tableId}`, statsOfTableId: tableId };
}

function selected(...ids: string[]): Partial<MenuContext> {
	return {
		selectedIds: ids,
		selectedStatsOf: ids.filter((id) => id.startsWith('stats:')).map((id) => id.slice('stats:'.length)),
	};
}

function menu(overrides: Partial<MenuContext>): MenuItemModel[] {
	return resolveMenu(flowMenuActions, { ...base, ...overrides }, handlers);
}

function summary(items: MenuItemModel[]): [string, boolean][] {
	return items.map((item): [string, boolean] => [item.label, item.enabled]);
}

function find(items: MenuItemModel[], label: string): MenuItemModel {
	const item: MenuItemModel | undefined = items.find((candidate) => candidate.label === label);

	if (!item) {
		throw new Error(`No menu item "${label}"`);
	}

	return item;
}

beforeEach(() => jest.clearAllMocks());

describe('flow context menu', () => {
	test('background offers the whole-diagram export and the view actions', () => {
		expect(summary(menu({}))).toEqual([
			['Export as', true],
			['Fit view', true],
			['Lock layout', true],
		]);
	});

	test('background with a selection adds the selected export', () => {
		expect(summary(menu({ selectedIds: ['db.a', 'db.c'] }))).toEqual([
			['Export as', true],
			['Export selected as', true],
			['Fit view', true],
			['Lock layout', true],
		]);
	});

	test('the lock entry follows the lock state', () => {
		expect(menu({ locked: true }).map((item) => item.label)).toContain('Unlock layout');
		expect(menu({ locked: true }).map((item) => item.label)).not.toContain('Lock layout');
	});

	test('fit view and the lock toggle call their handlers', () => {
		const items: MenuItemModel[] = menu({});

		find(items, 'Fit view').run();
		find(items, 'Lock layout').run();

		expect(handlers.fitView).toHaveBeenCalledTimes(1);
		expect(handlers.toggleLock).toHaveBeenCalledTimes(1);
	});

	test('view actions are left out on any node', () => {
		const labels = (items: MenuItemModel[]): string[] => items.map((item) => item.label);

		expect(labels(menu(onTable('db.a')))).not.toContain('Fit view');
		expect(labels(menu(onStats('db.a')))).not.toContain('Lock layout');
	});

	test('a table offers only its own stats', () => {
		expect(summary(menu(onTable('db.a')))).toEqual([['Show stats', true]]);
	});

	test('a selected table offers the selected export, but no stats for selected while it is alone', () => {
		expect(summary(menu({ ...onTable('db.a'), ...selected('db.a') }))).toEqual([
			['Show stats', true],
			['Export selected as', true],
		]);
	});

	test('a table selected together with other nodes offers both the table and the selected actions', () => {
		expect(summary(menu({ ...onTable('db.a'), ...selected('db.a', 'db.b', 'db.c') }))).toEqual([
			['Show stats', true],
			['Show stats for selected', true],
			['Export selected as', true],
		]);
	});

	test('a table outside the selection offers only its own stats', () => {
		expect(summary(menu({ ...onTable('db.a'), ...selected('db.b', 'db.c') }))).toEqual([['Show stats', true]]);
		expect(summary(menu({ ...onStats('db.a'), ...selected('db.b', 'db.c') }))).toEqual([
			['Reload stats', true],
			['Close', true],
		]);
	});

	test('stats actions are grayed out when no table they apply to has stats', () => {
		expect(summary(menu({ ...onTable('db.c'), ...selected('db.c', 'db.d') }))).toEqual([
			['Show stats', false],
			['Show stats for selected', false],
			['Export selected as', true],
		]);
	});

	test('an unselected stats node offers the single reload and close', () => {
		expect(summary(menu(onStats('db.a')))).toEqual([
			['Reload stats', true],
			['Close', true],
		]);
		expect(summary(menu({ ...onStats('db.a'), ...selected('db.b', 'db.c') }))).toEqual([
			['Reload stats', true],
			['Close', true],
		]);
	});

	test('a stats node that is the only selected node offers the single reload and close', () => {
		expect(summary(menu({ ...onStats('db.a'), ...selected('stats:db.a') }))).toEqual([
			['Reload stats', true],
			['Export selected as', true],
			['Close', true],
		]);
	});

	test('a selected stats node with other nodes selected offers reload and close of the selected', () => {
		expect(summary(menu({ ...onStats('db.a'), ...selected('stats:db.a', 'stats:db.b') }))).toEqual([
			['Reload selected', true],
			['Export selected as', true],
			['Close selected', true],
		]);
		expect(summary(menu({ ...onStats('db.a'), ...selected('stats:db.a', 'db.b') }))).toEqual([
			['Show stats for selected', true],
			['Reload selected', true],
			['Export selected as', true],
			['Close selected', true],
		]);
	});

	test('the single reload and close act on the clicked stats node alone', () => {
		const items: MenuItemModel[] = menu({ ...onStats('db.a'), ...selected('stats:db.b', 'db.c') });

		find(items, 'Reload stats').run();
		find(items, 'Close').run();

		expect(handlers.showStats).toHaveBeenCalledWith(['db.a']);
		expect(handlers.closeStats).toHaveBeenCalledWith(['db.a']);
	});

	test('reload and close of the selected act on every selected stats node', () => {
		const items: MenuItemModel[] = menu({ ...onStats('db.a'), ...selected('stats:db.a', 'stats:db.b', 'db.c') });

		find(items, 'Reload selected').run();
		find(items, 'Close selected').run();

		expect(handlers.showStats).toHaveBeenCalledWith(['db.a', 'db.b']);
		expect(handlers.closeStats).toHaveBeenCalledWith(['db.a', 'db.b']);
	});

	test('tables and the background offer neither reload nor close', () => {
		const labels = (items: MenuItemModel[]): string[] => items.map((item) => item.label);

		expect(labels(menu(onTable('db.a')))).not.toContain('Close');
		expect(labels(menu({ ...onTable('db.a'), ...selected('db.a', 'db.b') }))).not.toContain('Close selected');
		expect(labels(menu({ selectedIds: ['db.a'] }))).not.toContain('Reload stats');
	});

	test('exports offer every format and plain actions offer none', () => {
		const items: MenuItemModel[] = menu({ ...onTable('db.a'), ...selected('db.a') });

		expect(find(items, 'Export selected as').choices?.map((choice) => choice.label)).toEqual(['PDF', 'SVG']);
		expect(find(items, 'Show stats').choices).toBeNull();
	});

	test('actions run against the context they were resolved for', () => {
		const items: MenuItemModel[] = menu({ ...onTable('db.a'), ...selected('db.a', 'db.b', 'db.c', 'stats:db.b') });

		find(items, 'Show stats').run();
		find(items, 'Show stats for selected').run();

		expect(handlers.showStats).toHaveBeenNthCalledWith(1, ['db.a']);
		expect(handlers.showStats).toHaveBeenNthCalledWith(2, ['db.a', 'db.b']);
	});

	test('export choices pass their format, and the selection only for the selected export', () => {
		const items: MenuItemModel[] = menu({ selectedIds: ['db.b', 'db.c'] });

		find(items, 'Export as').choices?.[1].run();
		find(items, 'Export selected as').choices?.[0].run();

		expect(handlers.exportDiagram).toHaveBeenNthCalledWith(1, 'SVG', undefined);
		expect(handlers.exportDiagram).toHaveBeenNthCalledWith(2, 'PDF', ['db.b', 'db.c']);
	});

	test('actions are grouped so the menu can separate stats from export', () => {
		expect(menu({ ...onTable('db.a'), ...selected('db.a') }).map((item) => item.group)).toEqual(['stats', 'export']);
	});
});

describe('open in sandbox', () => {
	const sandboxTableIds: ReadonlySet<string> = new Set(['db.a']);

	test('is hidden without a sandbox, on the canvas and on stats', () => {
		[menu(onTable('db.a')), menu({ sandboxTableIds }), menu({ ...onStats('db.a'), sandboxTableIds })].forEach(
			(items) => {
				expect(items.some((item) => item.label === 'Open in sandbox')).toBe(false);
			},
		);
	});

	test('is enabled only on qualified tables', () => {
		expect(find(menu({ ...onTable('db.a'), sandboxTableIds }), 'Open in sandbox').enabled).toBe(true);
		expect(find(menu({ ...onTable('db.b'), sandboxTableIds }), 'Open in sandbox').enabled).toBe(false);
	});

	test('opens the clicked table', () => {
		find(menu({ ...onTable('db.a'), sandboxTableIds }), 'Open in sandbox').run();

		expect(handlers.openSandbox).toHaveBeenCalledWith('db.a');
	});
});
