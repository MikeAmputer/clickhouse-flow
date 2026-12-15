import {
	flowMenuActions,
	resolveMenu,
	type MenuContext,
	type MenuHandlers,
	type MenuItemModel,
} from '../app/utils/flowMenu';

const handlers: MenuHandlers = { showStats: jest.fn(), exportDiagram: jest.fn() };

const base: MenuContext = {
	tableId: null,
	selectedIds: [],
	statsTableIds: new Set(['db.a', 'db.b']),
};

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
	test('background offers only the whole-diagram export', () => {
		expect(summary(menu({}))).toEqual([['Export as', true]]);
	});

	test('background with a selection adds only the selected export', () => {
		expect(summary(menu({ selectedIds: ['db.a', 'db.c'] }))).toEqual([
			['Export as', true],
			['Export selected as', true],
		]);
	});

	test('a table offers only its own stats', () => {
		expect(summary(menu({ tableId: 'db.a' }))).toEqual([['Show stats', true]]);
	});

	test('a table with a single selected node does not offer stats for selected', () => {
		expect(summary(menu({ tableId: 'db.a', selectedIds: ['db.b'] }))).toEqual([
			['Show stats', true],
			['Export selected as', true],
		]);
	});

	test('a table with several selected nodes offers both the table and the selected actions', () => {
		expect(summary(menu({ tableId: 'db.a', selectedIds: ['db.b', 'db.c'] }))).toEqual([
			['Show stats', true],
			['Show stats for selected', true],
			['Export selected as', true],
		]);
	});

	test('stats actions are grayed out when no table they apply to has stats', () => {
		expect(summary(menu({ tableId: 'db.c', selectedIds: ['db.c', 'db.d'] }))).toEqual([
			['Show stats', false],
			['Show stats for selected', false],
			['Export selected as', true],
		]);
	});

	test('exports offer every format and plain actions offer none', () => {
		const items: MenuItemModel[] = menu({ tableId: 'db.a', selectedIds: ['db.b'] });

		expect(find(items, 'Export selected as').choices?.map((choice) => choice.label)).toEqual(['PDF', 'SVG']);
		expect(find(items, 'Show stats').choices).toBeNull();
	});

	test('actions run against the context they were resolved for', () => {
		const items: MenuItemModel[] = menu({ tableId: 'db.a', selectedIds: ['db.b', 'db.c', 'stats:db.b'] });

		find(items, 'Show stats').run();
		find(items, 'Show stats for selected').run();

		expect(handlers.showStats).toHaveBeenNthCalledWith(1, ['db.a']);
		expect(handlers.showStats).toHaveBeenNthCalledWith(2, ['db.b']);
	});

	test('export choices pass their format, and the selection only for the selected export', () => {
		const items: MenuItemModel[] = menu({ selectedIds: ['db.b', 'db.c'] });

		find(items, 'Export as').choices?.[1].run();
		find(items, 'Export selected as').choices?.[0].run();

		expect(handlers.exportDiagram).toHaveBeenNthCalledWith(1, 'SVG', undefined);
		expect(handlers.exportDiagram).toHaveBeenNthCalledWith(2, 'PDF', ['db.b', 'db.c']);
	});

	test('actions are grouped so the menu can separate stats from export', () => {
		expect(menu({ tableId: 'db.a', selectedIds: ['db.b'] }).map((item) => item.group)).toEqual(['stats', 'export']);
	});
});
