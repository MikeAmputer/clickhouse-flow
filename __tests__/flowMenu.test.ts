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
	exportFormat: 'PDF',
};

function menu(overrides: Partial<MenuContext>): MenuItemModel[] {
	return resolveMenu(flowMenuActions, { ...base, ...overrides }, handlers);
}

function summary(items: MenuItemModel[]): [string, boolean][] {
	return items.map((item): [string, boolean] => [item.label, item.enabled]);
}

beforeEach(() => jest.clearAllMocks());

describe('flow context menu', () => {
	test('background offers only the whole-diagram export', () => {
		expect(summary(menu({}))).toEqual([['Export to PDF', true]]);
	});

	test('background with a selection adds only the selected export', () => {
		expect(summary(menu({ selectedIds: ['db.a', 'db.c'] }))).toEqual([
			['Export to PDF', true],
			['Export selected to PDF', true],
		]);
	});

	test('a table offers only its own stats', () => {
		expect(summary(menu({ tableId: 'db.a' }))).toEqual([['Show stats', true]]);
	});

	test('a table with a single selected node does not offer stats for selected', () => {
		expect(summary(menu({ tableId: 'db.a', selectedIds: ['db.b'] }))).toEqual([
			['Show stats', true],
			['Export selected to PDF', true],
		]);
	});

	test('a table with several selected nodes offers both the table and the selected actions', () => {
		expect(summary(menu({ tableId: 'db.a', selectedIds: ['db.b', 'db.c'] }))).toEqual([
			['Show stats', true],
			['Show stats for selected', true],
			['Export selected to PDF', true],
		]);
	});

	test('stats actions are grayed out when no table they apply to has stats', () => {
		expect(summary(menu({ tableId: 'db.c', selectedIds: ['db.c', 'db.d'] }))).toEqual([
			['Show stats', false],
			['Show stats for selected', false],
			['Export selected to PDF', true],
		]);
	});

	test('labels follow the configured export format', () => {
		expect(summary(menu({ exportFormat: 'SVG', selectedIds: ['db.a'] })).map(([label]) => label)).toEqual([
			'Export to SVG',
			'Export selected to SVG',
		]);
	});

	test('actions run against the context they were resolved for', () => {
		const items: MenuItemModel[] = menu({ tableId: 'db.a', selectedIds: ['db.b', 'db.c', 'stats:db.b'] });
		const run = (label: string): void => items.find((item) => item.label === label)?.run();
		const whole: MenuItemModel[] = menu({ selectedIds: ['db.b'] });

		run('Show stats');
		run('Show stats for selected');
		whole.find((item) => item.label === 'Export to PDF')?.run();
		run('Export selected to PDF');

		expect(handlers.showStats).toHaveBeenNthCalledWith(1, ['db.a']);
		expect(handlers.showStats).toHaveBeenNthCalledWith(2, ['db.b']);
		expect(handlers.exportDiagram).toHaveBeenNthCalledWith(1);
		expect(handlers.exportDiagram).toHaveBeenNthCalledWith(2, ['db.b', 'db.c', 'stats:db.b']);
	});

	test('actions are grouped so the menu can separate stats from export', () => {
		expect(menu({ tableId: 'db.a', selectedIds: ['db.b'] }).map((item) => item.group)).toEqual(['stats', 'export']);
	});
});
