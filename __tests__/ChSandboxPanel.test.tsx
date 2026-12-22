import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import ChSandboxPanel from '../app/components/sandbox/ChSandboxPanel';
import type { ChTableProps } from '../app/components/ChTable';
import {
	clearSandboxTables,
	copySandboxRows,
	copySandboxText,
	deleteSandboxRows,
	insertSandboxRows,
	pasteSandboxRows,
	readSandboxTable,
	refreshSandboxView,
} from '../app/sandbox/actions';
import type { SandboxSelection } from '../app/sandbox/selection';
import type { SandboxObject, SandboxTableData } from '../app/sandbox/session';
import type { ActiveSandbox } from '../app/sandbox/useSandbox';

jest.mock('../app/sandbox/actions', () => ({
	clearSandboxTables: jest.fn(),
	copySandboxRows: jest.fn(),
	copySandboxText: jest.fn(),
	deleteSandboxRows: jest.fn(),
	insertSandboxRows: jest.fn(),
	pasteSandboxRows: jest.fn(),
	readSandboxTable: jest.fn(),
	refreshSandboxView: jest.fn(),
}));

const lineage: string[] = [
	'd.source',
	'd.lookup',
	'd.view',
	'd.target',
	'd.spread',
	'd.nightly',
	'd.queue',
	'd.sink',
	'd.live',
	'd.report',
];

const engines: ReadonlyMap<string, string> = new Map([
	['d.queue', 'Kafka'],
	['d.sink', 'Kafka'],
	['d.spread', 'Distributed'],
	['d.live', 'LiveView'],
]);

const selection: SandboxSelection = {
	roles: new Map([
		['d.source', 'table'],
		['d.lookup', 'dictionary'],
		['d.view', 'materialized-view'],
		['d.target', 'table'],
		['d.nightly', 'refreshable-view'],
		['d.queue', 'stand-in'],
		['d.sink', 'stand-in'],
		['d.report', 'view'],
	]),
	redirects: new Map([['d.spread', 'd.source']]),
	links: [
		{ source: 'd.source', target: 'd.view', isJoin: false },
		{ source: 'd.lookup', target: 'd.view', isJoin: true },
		{ source: 'd.view', target: 'd.target', isJoin: false },
		{ source: 'd.view', target: 'd.sink', isJoin: false },
		{ source: 'd.nightly', target: 'd.target', isJoin: false },
		{ source: 'd.target', target: 'd.report', isJoin: false },
	],
	lineages: new Map(lineage.map((name): [string, string[]] => [name, lineage])),
};

const tables = new Map(
	lineage.map((name): [string, ChTableProps] => [
		name,
		{
			fullName: name,
			presentationName: name.slice(2),
			engine: engines.get(name) ?? 'MergeTree',
			createCommand: `CREATE TABLE ${name}`,
			asSelect: 'SELECT id FROM d.source',
		} as unknown as ChTableProps,
	]),
);

const makeData = (overrides: Partial<SandboxTableData> = {}): SandboxTableData => ({
	columns: [
		{ name: 'id', type: 'UInt64', kind: '', editable: true },
		{ name: 'name', type: 'Nullable(String)', kind: '', editable: true },
		{ name: 'day', type: 'Date', kind: 'MATERIALIZED', editable: false },
	],
	rows: [
		['1', 'one', '2026-12-20'],
		['2', null, '2026-12-20'],
	],
	rowIds: ['a-1', 'a-2'],
	canInsert: true,
	canMerge: false,
	hasMore: false,
	hint: null,
	...overrides,
});

const onReopen = jest.fn();

class FakeResizeObserver implements ResizeObserver {
	public observe(): void {}
	public unobserve(): void {}
	public disconnect(): void {}
}

global.ResizeObserver = FakeResizeObserver;

type HarnessProps = {
	start: string;
	id?: string | null;
	error?: string | null;
	objects?: SandboxObject[];
	allowsRealData?: boolean;
	maxRows?: number;
};

const Harness: React.FC<HarnessProps> = ({
	start,
	id = 'box',
	error = null,
	objects = [],
	allowsRealData = true,
	maxRows = 1000,
}) => {
	const [selected, setSelected] = useState<string>(start);
	const sandbox: ActiveSandbox = {
		start,
		selected,
		id,
		error,
		objects: new Map(objects.map((object): [string, SandboxObject] => [object.name, object])),
	};

	return (
		<>
			{lineage.map((name) => (
				<button key={name} onClick={() => setSelected(name)}>{`node ${name}`}</button>
			))}
			<ChSandboxPanel
				configName="shown"
				allowsRealData={allowsRealData}
				maxRows={maxRows}
				sandbox={sandbox}
				selection={selection}
				tables={tables}
				onSelect={setSelected}
				onReopen={onReopen}
			/>
		</>
	);
};

const show = async (props: HarnessProps): Promise<void> => {
	await act(async () => {
		render(<Harness {...props} />);
	});
};

const click = async (element: HTMLElement): Promise<void> => {
	await act(async () => {
		fireEvent.click(element);
	});
};

const actions = (): HTMLElement => screen.getByRole('toolbar', { name: 'sandbox-actions' });
const button = (name: string): HTMLElement => within(actions()).getByRole('button', { name });
const status = (): string | null => screen.getByLabelText('sandbox-status').textContent;
const selectNode = (name: string): Promise<void> => click(screen.getByRole('button', { name: `node ${name}` }));

const choose = async (menu: string, choice: string): Promise<void> => {
	await click(button(menu));
	await click(screen.getByRole('menuitem', { name: choice }));
};

const type = (label: string, value: string): void => {
	fireEvent.change(screen.getAllByRole('textbox', { name: label })[0], { target: { value } });
};

const paste = (text: string): void => {
	fireEvent.paste(screen.getByLabelText('sandbox-rows'), { clipboardData: { getData: () => text } });
};

const addRow = async (values: Record<string, string> = {}): Promise<void> => {
	await click(button('Row'));

	for (const [label, value] of Object.entries(values)) {
		fireEvent.change(screen.getAllByRole('textbox', { name: label }).at(-1) as HTMLElement, { target: { value } });
	}
};

const insertedRows = (): unknown => {
	const [id, table, { rows }] = jest.mocked(insertSandboxRows).mock.calls[0];

	expect([id, table]).toEqual(['box', 'd.source']);

	return JSON.parse(rows);
};

beforeEach(() => {
	jest.mocked(readSandboxTable).mockResolvedValue({ ok: true, data: makeData() });
	jest.mocked(insertSandboxRows).mockResolvedValue({ ok: true, viewFailure: null, reloadFailures: [] });
	jest.mocked(deleteSandboxRows).mockResolvedValue({ ok: true, reloadFailures: [] });
	jest.mocked(clearSandboxTables).mockResolvedValue({ ok: true, reloadFailures: [] });
	jest.mocked(copySandboxRows).mockResolvedValue({ ok: true, problems: [] });
	jest.mocked(pasteSandboxRows).mockResolvedValue({ ok: true, viewFailure: null, reloadFailures: [] });
	jest.mocked(refreshSandboxView).mockResolvedValue({ ok: true, reloadFailures: [] });
	onReopen.mockReset();
});

describe('opening', () => {
	test('shows that the copies are being created', async () => {
		await show({ start: 'd.source', id: null });

		expect(screen.getByLabelText('Creating the sandbox')).toBeTruthy();
		expect(readSandboxTable).not.toHaveBeenCalled();
	});

	test('shows why it failed, and tries again', async () => {
		await show({ start: 'd.source', id: null, error: 'Not enough privileges.' });

		expect(screen.getByRole('alert').textContent).toBe('Not enough privileges.');
		await click(screen.getByRole('button', { name: 'Try again' }));
		expect(onReopen).toHaveBeenCalled();
	});
});

describe('the selected table', () => {
	test('only its rows are loaded', async () => {
		await show({ start: 'd.source' });

		expect(jest.mocked(readSandboxTable).mock.calls).toEqual([['box', 'd.source', false]]);
		expect(screen.getByRole('cell', { name: 'one' })).toBeTruthy();
		expect(screen.getByRole('cell', { name: 'NULL' })).toBeTruthy();
		expect(status()).toBe('2 rows');

		await selectNode('d.target');

		expect(readSandboxTable).toHaveBeenLastCalledWith('box', 'd.target', false);
	});

	test('a plain view shows its rows, read-only', async () => {
		jest.mocked(readSandboxTable).mockResolvedValue({ ok: true, data: makeData({ canInsert: false, rowIds: null }) });
		await show({ start: 'd.report' });

		expect(readSandboxTable).toHaveBeenCalledWith('box', 'd.report', false);
		expect(
			within(actions())
				.getAllByRole('button')
				.map((item) => item.textContent),
		).toEqual(['Copy', 'Reload', 'Clear']);

		await click(button('Clear'));

		expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['The whole sandbox']);
	});

	test('a materialized view keeps no rows, and leads to its target', async () => {
		await show({ start: 'd.view' });

		expect(readSandboxTable).not.toHaveBeenCalled();
		expect(
			screen.getByText(
				'A materialized view keeps no rows of its own. It writes the rows it makes from each insert into target.',
			),
		).toBeTruthy();

		await click(button('Show target'));

		expect(readSandboxTable).toHaveBeenCalledWith('box', 'd.target', false);
	});

	test('a refreshable view runs on request', async () => {
		await show({ start: 'd.nightly' });
		await click(button('Refresh'));

		expect(refreshSandboxView).toHaveBeenCalledWith('box', 'd.nightly');
		expect(screen.getByRole('alert').textContent).toBe('The view ran. Its result is in target.');
		expect(readSandboxTable).not.toHaveBeenCalled();
	});

	test('a view that would feed itself warns that it is not created', async () => {
		const problem =
			'Not the real behavior. In the sandbox the rows this view writes into d.target would come back to it.';

		await show({ start: 'd.view', objects: [{ name: 'd.view', problem, note: null, isWarning: true, engine: null }] });

		expect(screen.getByText(problem).closest('.MuiAlert-colorWarning')).not.toBeNull();
		expect(screen.queryByRole('toolbar')).toBeNull();
	});

	test('a left out table says why', async () => {
		await show({ start: 'd.source' });
		await selectNode('d.live');

		expect(
			screen.getByText('d.live is not copied to the sandbox, because the sandbox does not support LiveView tables.'),
		).toBeTruthy();
		expect(screen.queryByRole('toolbar')).toBeNull();
	});

	test('a replaced table warns that it does not behave as in production', async () => {
		const note = 'Not the real behavior. In production this Kafka table sends the rows written to it as messages.';

		await show({
			start: 'd.sink',
			objects: [{ name: 'd.sink', problem: null, note, isWarning: true, engine: 'MergeTree' }],
		});

		expect(screen.getByText('Kafka → MergeTree')).toBeTruthy();
		expect(screen.getByText(note).closest('.MuiAlert-colorWarning')).not.toBeNull();
		expect(readSandboxTable).toHaveBeenCalledWith('box', 'd.sink', false);
	});

	test('a note about a copy is information', async () => {
		const note = 'The copy is not replicated.';

		await show({
			start: 'd.target',
			objects: [{ name: 'd.target', problem: null, note, isWarning: false, engine: null }],
		});

		expect(screen.getByText(note).closest('.MuiAlert-colorInfo')).not.toBeNull();
	});

	test('a Distributed table shows the copy of its local table, with a warning', async () => {
		const note = 'Not the real behavior. The sandbox has no shards: reads and writes go to the copy of d.source.';

		await show({
			start: 'd.spread',
			objects: [{ name: 'd.spread', problem: null, note, isWarning: true, engine: 'MergeTree' }],
		});

		expect(screen.getByText('Distributed → MergeTree')).toBeTruthy();
		expect(screen.getByText(note).closest('.MuiAlert-colorWarning')).not.toBeNull();
		expect(readSandboxTable).toHaveBeenCalledWith('box', 'd.source', false);

		await addRow({ id: '4', name: 'four' });
		await click(button('Save'));

		expect(insertedRows()).toEqual([{ id: '4', name: 'four' }]);
	});

	test('a dictionary that loads from a copied table is read-only', async () => {
		jest.mocked(readSandboxTable).mockResolvedValue({ ok: true, data: makeData({ canInsert: false, rowIds: null }) });
		await show({ start: 'd.lookup' });

		expect(within(actions()).queryByRole('button', { name: 'Row' })).toBeNull();

		await click(button('Clear'));

		expect(screen.getByRole('menuitem', { name: 'This table' }).getAttribute('aria-disabled')).toBe('true');
	});

	test('a table that could not be created shows the reason', async () => {
		await show({
			start: 'd.view',
			objects: [{ name: 'd.view', problem: 'It reads x.y.', note: null, isWarning: false, engine: null }],
		});

		expect(screen.getByText('It reads x.y.')).toBeTruthy();
		expect(readSandboxTable).not.toHaveBeenCalled();
	});

	test('its definition is on the second tab', async () => {
		await show({ start: 'd.source' });
		await click(screen.getByRole('tab', { name: 'Definition' }));

		await waitFor(() =>
			expect(screen.getByLabelText('sandbox-definition').textContent).toContain('CREATE TABLE d.source'),
		);
	});

	test('a view shows its whole CREATE statement too, not only its query', async () => {
		await show({ start: 'd.view' });
		await click(screen.getByRole('tab', { name: 'Definition' }));

		await waitFor(() =>
			expect(screen.getByLabelText('sandbox-definition').textContent).toContain('CREATE TABLE d.view'),
		);
	});

	test('merged rows are read with FINAL', async () => {
		jest.mocked(readSandboxTable).mockResolvedValue({ ok: true, data: makeData({ canMerge: true }) });
		await show({ start: 'd.target' });
		await click(button('Merged'));

		expect(readSandboxTable).toHaveBeenLastCalledWith('box', 'd.target', true);
		expect(button('Merged').getAttribute('aria-pressed')).toBe('true');
	});
});

const openRow = (index: number): Promise<void> => click(screen.getAllByRole('button', { name: 'Items' })[index]);

const choices = (label: string): string[] =>
	within(screen.getByRole('combobox', { name: label }))
		.getAllByRole('option')
		.map((option) => option.textContent as string);

const pick = (label: string, choice: string): void => {
	const select: HTMLElement = screen.getByRole('combobox', { name: label });
	const option: HTMLOptionElement = within(select).getByRole('option', { name: choice });

	fireEvent.change(select, { target: { value: option.value } });
};

describe('long values', () => {
	test('are shown on hover only where they are cut off', async () => {
		const longText: string = `${'word '.repeat(40)}end`;
		jest.mocked(readSandboxTable).mockResolvedValue({
			ok: true,
			data: makeData({
				rows: [
					['1', 'one', '2026-12-20'],
					['2', longText, '2026-12-20'],
					['3', 'two\nlines', '2026-12-20'],
				],
			}),
		});
		await show({ start: 'd.source' });

		expect(screen.getAllByRole('cell').map((cell) => cell.getAttribute('title'))).toEqual([
			...[null, null, null],
			...[null, longText, null],
			...[null, 'two\nlines', null],
		]);
		expect(screen.queryByRole('button', { name: 'Items' })).toBeNull();
	});
});

describe('values with several parts', () => {
	const nestedData: SandboxTableData = makeData({
		columns: [
			{ name: 'id', type: 'UInt64', kind: '', editable: true },
			{ name: 'state', type: "Nullable(Enum8('new' = 1, 'it\\'s paid' = 2))", kind: '', editable: true },
			{ name: 'tags', type: 'Array(String)', kind: '', editable: true },
			{ name: 'orders', type: "Nested(count UInt8, status Enum8('new' = 1, 'old' = 2))", kind: '', editable: true },
			{ name: 'copied', type: 'Array(String)', kind: 'MATERIALIZED', editable: false },
		],
		rows: [['1', 'new', "['a','b']", "[(5,'old')]", '[]']],
		rowIds: ['a-1'],
	});

	beforeEach(() => {
		jest.mocked(readSandboxTable).mockResolvedValue({ ok: true, data: nestedData });
	});

	test('open below their row, and close again', async () => {
		await show({ start: 'd.source' });

		expect(screen.getAllByRole('button', { name: 'Items' })).toHaveLength(1);

		await openRow(0);

		expect(screen.getByRole('group', { name: 'tags' })).toBeTruthy();
		expect(status()).toBe('1 row');

		await openRow(0);

		expect(screen.queryByRole('group')).toBeNull();
	});

	test('share the width of a field in all rows, until it is fitted again', async () => {
		HTMLElement.prototype.setPointerCapture = jest.fn();
		HTMLElement.prototype.hasPointerCapture = () => true;
		jest.mocked(readSandboxTable).mockResolvedValue({
			ok: true,
			data: {
				...nestedData,
				rows: [...nestedData.rows, ['2', 'new', '[]', "[(6,'new')]", '[]']],
				rowIds: ['a-1', 'a-2'],
			},
		});
		await show({ start: 'd.source' });
		await openRow(0);
		await openRow(1);

		const widths = (): string[] => ['5', '6'].map((count) => screen.getByText(count).style.width);
		const [handle] = screen.getAllByRole('separator', { name: 'Resize orders.count items' });

		fireEvent(handle, new MouseEvent('pointerdown', { bubbles: true, clientX: 0 }));
		fireEvent(handle, new MouseEvent('pointermove', { bubbles: true, clientX: 212 }));
		expect(widths()).toEqual(['200px', '200px']);

		fireEvent.doubleClick(handle);
		expect(widths()).toEqual(['', '']);
	});

	test('close when the rows are loaded again', async () => {
		jest
			.mocked(readSandboxTable)
			.mockImplementation(async () => ({ ok: true, data: { ...nestedData, rows: [...nestedData.rows] } }));
		await show({ start: 'd.source' });
		await openRow(0);
		await click(button('Reload'));

		expect(screen.queryByRole('group')).toBeNull();
	});

	test('a new row opens only if it has such a column to fill', async () => {
		const [id, , , , copied] = nestedData.columns;
		jest.mocked(readSandboxTable).mockResolvedValue({
			ok: true,
			data: { ...nestedData, columns: [id, copied], rows: [['1', "['a']"]] },
		});
		await show({ start: 'd.source' });
		await click(button('Row'));

		expect(screen.getAllByRole('button', { name: 'Items' })).toHaveLength(1);
	});

	test('are shown item by item', async () => {
		await show({ start: 'd.source' });
		await openRow(0);

		const orders: HTMLElement = screen.getByRole('table', { name: 'orders' });

		expect(
			within(orders)
				.getAllByRole('row')
				.map((row) => row.textContent),
		).toEqual(['countstatus', '15old']);
		expect(within(screen.getByRole('table', { name: 'tags' })).getAllByRole('row')).toHaveLength(2);
		expect(screen.getByRole('group', { name: 'copied' }).textContent).toContain('empty');
		expect(screen.queryByRole('textbox')).toBeNull();
		expect(screen.queryByRole('button', { name: 'Add to tags' })).toBeNull();
	});

	test('an Enum is chosen from a list', async () => {
		await show({ start: 'd.source' });
		await click(button('Row'));

		expect(choices('state')).toEqual(['NULL', 'new', "it's paid"]);

		pick('state', "it's paid");
		await click(button('Save'));

		expect(insertedRows()).toEqual([{ state: "it's paid" }]);
	});

	test('an Enum value that does not exist stays visible', async () => {
		const read = await jest.mocked(readSandboxTable)('box', 'd.source', false);
		const data = (read as { data: SandboxTableData }).data;
		const row = data.columns.map((column) => (column.name === 'state' ? 'unknown' : null));
		jest.mocked(readSandboxTable).mockResolvedValue({ ok: true, data: { ...data, rows: [row] } });
		await show({ start: 'd.source' });
		await click(screen.getByRole('cell', { name: 'unknown' }));
		await click(button('Duplicate'));

		expect(choices('state')).toEqual(['NULL', 'new', "it's paid", 'unknown']);
		expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'state' }).selectedOptions[0].text).toBe('unknown');
	});

	test('can be filled without writing brackets', async () => {
		await show({ start: 'd.source' });
		await click(button('Row'));

		expect(screen.queryByRole('group')).toBeNull();

		fireEvent.focus(screen.getByRole('textbox', { name: 'tags' }));

		expect(screen.getAllByRole('group').map((group) => group.getAttribute('aria-label'))).toEqual(['tags', 'orders']);

		await click(screen.getByRole('button', { name: 'Add to tags' }));
		type('tags 1', "it's, [me]");
		await click(screen.getByRole('button', { name: 'Add to orders' }));
		type('orders 1 count', '7');
		pick('orders 1 status', 'old');
		await click(screen.getByRole('button', { name: 'Add to orders' }));
		await click(screen.getByRole('button', { name: 'Add to orders' }));
		await click(screen.getByRole('button', { name: 'Remove orders 2' }));

		expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'orders' }).value).toBe("[(7,'old'),(0,'new')]");

		await click(button('Save'));

		expect(insertedRows()).toEqual([{ tags: "['it\\'s, [me]']", orders: "[(7,'old'),(0,'new')]" }]);
	});

	test('a number can be cleared while typing', async () => {
		await show({ start: 'd.source' });
		await addRow({ orders: "[(5,'new')]" });
		await openRow(1);
		type('orders 1 count', '');

		const count: HTMLInputElement = screen.getByRole('textbox', { name: 'orders 1 count' });

		expect(count.value).toBe('');
		expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'orders' }).value).toBe("[(0,'new')]");

		fireEvent.blur(count);

		expect(count.value).toBe('0');
	});

	test('keys and pasted text in an open row do not change the rows', async () => {
		await show({ start: 'd.source' });
		await addRow({ tags: "['x']" });
		await openRow(1);

		const tag: HTMLElement = screen.getByRole('textbox', { name: 'tags 1' });

		fireEvent.keyDown(screen.getByRole('button', { name: 'Remove tags 1' }), { key: 'Delete' });
		fireEvent.paste(tag, { clipboardData: { getData: () => 'a\tb\nc\td' } });

		expect(status()).toMatch(/\D1 not saved$/);
	});

	test('a long list is shown in parts', async () => {
		const tags: string = `[${Array.from({ length: 450 }, (_, index) => `'t${index}'`).join(',')}]`;
		jest
			.mocked(readSandboxTable)
			.mockResolvedValue({ ok: true, data: { ...nestedData, rows: [['1', 'new', tags, '[]', '[]']] } });
		await show({ start: 'd.source' });
		await openRow(0);

		const countShown = (): number => within(screen.getByRole('table', { name: 'tags' })).getAllByRole('row').length;

		expect(countShown()).toBe(200);
		await click(screen.getByRole('button', { name: 'Show more (250 left)' }));
		expect(countShown()).toBe(400);
	});
});

const alerts = (): [string, string | null][] =>
	screen
		.getAllByRole('alert')
		.map((alert) => [
			['warning', 'error'].find((level) => alert.className.toLowerCase().includes(level)) ?? 'info',
			alert.querySelector('.MuiAlert-message')?.textContent ?? null,
		]);

describe('new rows', () => {
	test('are saved in one insert, without the cells left blank', async () => {
		await show({ start: 'd.source' });
		await addRow({ id: '3' });
		await addRow({ id: '4', name: 'four' });
		await addRow({ id: '5', name: 'NULL' });

		expect(status()).toMatch(/\D3 not saved$/);

		await click(button('Save'));

		expect(insertSandboxRows).toHaveBeenCalledTimes(1);
		expect(insertedRows()).toEqual([{ id: '3' }, { id: '4', name: 'four' }, { id: '5', name: 'NULL' }]);
		expect(status()).toBe('2 rows');
		expect(readSandboxTable).toHaveBeenCalledTimes(2);
	});

	test('tell a null, an empty text and the word NULL apart', async () => {
		jest.mocked(readSandboxTable).mockResolvedValue({
			ok: true,
			data: {
				...makeData(),
				columns: [{ name: 'name', type: 'Nullable(String)', kind: 'DEFAULT', editable: true }],
				rows: [['NULL'], [null], ['']],
			},
		});
		await show({ start: 'd.source' });

		expect(screen.getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['NULL', 'NULL', 'empty']);

		await click(button('Row'));
		await click(button('Row'));
		await click(button('Row'));

		const cells: HTMLInputElement[] = screen.getAllByRole<HTMLInputElement>('textbox', { name: 'name' });

		expect(cells[0].placeholder).toBe('default');

		await click(screen.getAllByRole('button', { name: 'Switch name to NULL' })[0]);
		await click(screen.getAllByRole('button', { name: 'Switch name to NULL' })[0]);
		await click(screen.getAllByRole('button', { name: 'Switch name to empty' })[1]);
		fireEvent.change(cells[2], { target: { value: 'NULL' } });
		await click(button('Save'));

		expect(insertedRows()).toEqual([{ name: null }, { name: '' }, { name: 'NULL' }]);
	});

	test('can be discarded', async () => {
		await show({ start: 'd.source' });
		await click(button('Row'));
		await click(button('Cancel'));

		expect(status()).toBe('2 rows');
		expect(insertSandboxRows).not.toHaveBeenCalled();
	});

	test('stay when they cannot be saved', async () => {
		jest.mocked(insertSandboxRows).mockResolvedValue({ ok: false, error: 'Cannot parse abc.', gone: false });
		await show({ start: 'd.source' });
		await addRow({ id: 'abc', name: 'x' });
		await click(button('Save'));

		expect(screen.getByRole('alert').textContent).toBe('Cannot parse abc.');
		expect(status()).toMatch(/\D1 not saved$/);
	});

	test('that are too large for one request stay, with the reason', async () => {
		const size = jest.spyOn(Blob.prototype, 'size', 'get').mockReturnValue(50 * 1024 * 1024);
		await show({ start: 'd.source' });
		await addRow({ id: '3', name: 'x' });
		await click(button('Save'));
		size.mockRestore();

		expect(insertSandboxRows).not.toHaveBeenCalled();
		expect(screen.getByRole('alert').textContent).toMatch(/^These rows are larger than 50 MB/);
		expect(status()).toMatch(/\D1 not saved$/);
	});

	test('a view that fails is named, although the rows are saved', async () => {
		jest.mocked(insertSandboxRows).mockResolvedValue({
			ok: true,
			viewFailure: 'd.view failed: bad value',
			reloadFailures: [],
		});
		await show({ start: 'd.source' });
		await addRow({ id: '3', name: 'x' });
		await click(button('Save'));

		expect(screen.getByRole('alert').textContent).toBe(
			'The rows are saved in d.source, but no view processed them. d.view failed: bad value',
		);
		expect(status()).toBe('2 rows');
	});

	test('are saved, with a warning, when a dictionary fails to reload', async () => {
		jest.mocked(insertSandboxRows).mockResolvedValue({
			ok: true,
			viewFailure: null,
			reloadFailures: ['Could not reload the dictionary d.dict.'],
		});
		await show({ start: 'd.source' });
		await addRow({ id: '3', name: 'x' });
		await click(button('Save'));

		expect(alerts()).toEqual([
			['info', 'The rows are saved in d.source.'],
			['warning', 'Could not reload the dictionary d.dict.'],
		]);
		expect(status()).toBe('2 rows');
	});

	test('keeps what was saved when the next table cannot be read', async () => {
		await show({ start: 'd.source' });
		await addRow({ id: '3', name: 'x' });
		await selectNode('d.target');
		jest.mocked(readSandboxTable).mockResolvedValue({ ok: false, error: 'Cannot read.', gone: false });
		jest.mocked(insertSandboxRows).mockResolvedValue({
			ok: true,
			viewFailure: null,
			reloadFailures: ['Could not reload.'],
		});
		await click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Save' }));

		expect(alerts()).toEqual([
			['info', 'The rows are saved in d.source.'],
			['warning', 'Could not reload.'],
			['error', 'Cannot read.'],
		]);
	});

	test('show the note of the table above what happened', async () => {
		const copy: SandboxObject = {
			name: 'd.source',
			problem: null,
			note: 'Not the real behavior.',
			isWarning: true,
			engine: 'MergeTree',
		};

		await show({ start: 'd.source', objects: [copy] });
		await click(screen.getByRole('cell', { name: 'one' }));
		await click(button('Delete'));

		expect(alerts().map(([, text]) => text)).toEqual([
			'Not the real behavior.',
			'1 row deleted. Rows that views have already written stay where they are.',
		]);
	});

	test('can be copies of selected rows, without the columns that ClickHouse fills', async () => {
		await show({ start: 'd.source' });
		await click(screen.getByRole('cell', { name: 'one' }));
		await click(button('Duplicate'));
		await click(button('Save'));

		expect(insertedRows()).toEqual([{ id: '1', name: 'one' }]);
	});

	test('can be generated', async () => {
		await show({ start: 'd.source' });
		await click(button('Generate'));
		fireEvent.change(screen.getByRole('spinbutton', { name: 'Rows' }), { target: { value: '4' } });
		await click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Generate' }));

		await waitFor(() => expect(status()).toMatch(/\D4 not saved$/));
		expect(screen.getAllByRole<HTMLInputElement>('textbox', { name: 'id' }).map((input) => input.value)).toEqual([
			'3',
			'4',
			'5',
			'6',
		]);
	});

	describe('when another table is selected', () => {
		beforeEach(async () => {
			await show({ start: 'd.source' });
			await addRow({ id: '3', name: 'x' });
			await selectNode('d.target');
		});

		test('nothing is lost without asking', () => {
			expect(screen.getByRole('dialog').textContent).toContain('Save 1 row to source?');
			expect(readSandboxTable).toHaveBeenCalledTimes(1);
		});

		test('they can be saved first', async () => {
			await click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Save' }));

			expect(insertedRows()).toEqual([{ id: '3', name: 'x' }]);
			expect(readSandboxTable).toHaveBeenLastCalledWith('box', 'd.target', false);
		});

		test('they can be discarded', async () => {
			await click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Discard' }));

			expect(insertSandboxRows).not.toHaveBeenCalled();
			expect(readSandboxTable).toHaveBeenLastCalledWith('box', 'd.target', false);
		});

		test('cancelling goes back to them', async () => {
			await click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));

			expect(status()).toMatch(/\D1 not saved$/);
			expect(readSandboxTable).toHaveBeenCalledTimes(1);
		});
	});
});

describe('removing rows', () => {
	test('deletes exactly the selected rows', async () => {
		await show({ start: 'd.source' });
		await click(screen.getByRole('cell', { name: 'NULL' }));
		await click(button('Delete'));

		expect(deleteSandboxRows).toHaveBeenCalledWith('box', 'd.source', { rowIds: 'a-2' });
		expect(screen.getByRole('alert').textContent).toBe(
			'1 row deleted. Rows that views have already written stay where they are.',
		);
	});

	test('says when a dictionary fails to reload after deleting or clearing', async () => {
		const reloadFailure = 'Could not reload the dictionary d.dict.';

		jest.mocked(deleteSandboxRows).mockResolvedValue({ ok: true, reloadFailures: [reloadFailure] });
		jest.mocked(clearSandboxTables).mockResolvedValue({ ok: true, reloadFailures: [reloadFailure] });
		await show({ start: 'd.source' });
		await click(screen.getByRole('cell', { name: 'NULL' }));
		await click(button('Delete'));

		expect(alerts()).toEqual([
			['info', '1 row deleted. Rows that views have already written stay where they are.'],
			['warning', reloadFailure],
		]);

		await choose('Clear', 'This table');

		expect(screen.getByRole('alert').textContent).toBe(reloadFailure);
	});

	test('is not offered for single rows when their engine cannot do it, and says so', async () => {
		const copy: SandboxObject = { name: 'd.source', problem: null, note: null, isWarning: false, engine: 'Memory' };

		jest.mocked(readSandboxTable).mockResolvedValue({ ok: true, data: makeData({ rowIds: null }) });
		await show({ start: 'd.source', objects: [copy] });
		await click(screen.getByRole('cell', { name: 'one' }));

		expect(button('Delete').hasAttribute('disabled')).toBe(true);

		fireEvent.mouseOver(button('Delete').parentElement as HTMLElement);

		expect((await screen.findByRole('tooltip')).textContent).toBe(
			'Single rows of a Memory table cannot be deleted. Use Clear to remove all of them.',
		);
	});

	test('says that projections are why, when the table has them', async () => {
		const source = tables.get('d.source') as ChTableProps;

		tables.set('d.source', { ...source, projections: [{ name: 'p', query: 'SELECT id', options: '' }] });
		jest.mocked(readSandboxTable).mockResolvedValue({ ok: true, data: makeData({ rowIds: null }) });
		await show({ start: 'd.source' });
		await click(screen.getByRole('cell', { name: 'one' }));
		fireEvent.mouseOver(button('Delete').parentElement as HTMLElement);

		expect((await screen.findByRole('tooltip')).textContent).toBe(
			'This version of ClickHouse cannot delete single rows of a table with projections. Use Clear to remove all of them.',
		);
		tables.set('d.source', source);
	});

	test('still removes new rows that are not saved', async () => {
		jest.mocked(readSandboxTable).mockResolvedValue({ ok: true, data: makeData({ rowIds: null }) });
		await show({ start: 'd.source' });
		await click(button('Row'));
		fireEvent.focus(screen.getAllByRole('textbox', { name: 'id' })[0]);
		await click(button('Delete'));

		expect(status()).toBe('2 rows');
		expect(deleteSandboxRows).not.toHaveBeenCalled();
	});

	test.each([
		['This table', ['d.source']],
		['This table and everything after it', ['d.source', 'd.view', 'd.target', 'd.sink', 'd.report']],
		['The whole sandbox', lineage],
	])('%s can be cleared', async (choice, expected) => {
		await show({ start: 'd.source' });
		await choose('Clear', choice);

		expect(clearSandboxTables).toHaveBeenCalledWith('box', expected);
	});
});

describe('row limit', () => {
	test('warns when the table holds more rows than are shown', async () => {
		jest.mocked(readSandboxTable).mockResolvedValue({ ok: true, data: makeData({ hasMore: true }) });
		await show({ start: 'd.source', maxRows: 2 });

		expect(screen.getByRole('alert').textContent).toContain(
			'more rows in the table than the sandbox shows at once (2 rows)',
		);
	});

	test('duplicates only what fits, and says so', async () => {
		await show({ start: 'd.source', maxRows: 1 });
		await click(screen.getByRole('cell', { name: 'one' }));
		fireEvent.click(screen.getByRole('cell', { name: '2' }), { shiftKey: true });
		await click(button('Duplicate'));

		expect(screen.getByRole('alert').textContent).toContain('Only 1 of 2 rows added');
		expect(status()).toContain('1 not saved');
		expect(button('Row').hasAttribute('disabled')).toBe(true);
	});

	test('does not copy more rows than the limit', async () => {
		await show({ start: 'd.source', maxRows: 50 });
		await choose('Copy from real', 'Into this table…');

		const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Rows' });

		expect(input.value).toBe('50');
		fireEvent.change(input, { target: { value: '51' } });
		expect(input.value).toBe('50');
		await click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Copy' }));
		expect(copySandboxRows).toHaveBeenCalledWith('shown', 'box', ['d.source'], 50, false);
	});
});

describe('real rows', () => {
	test('are copied into the table', async () => {
		await show({ start: 'd.source' });
		await choose('Copy from real', 'Into this table…');

		expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Rows' }).value).toBe('100');
		await click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Copy' }));

		expect(copySandboxRows).toHaveBeenCalledWith('shown', 'box', ['d.source'], 100, false);
	});

	test('need a valid number of rows', async () => {
		await show({ start: 'd.source' });
		await choose('Copy from real', 'Into this table…');
		fireEvent.change(screen.getByRole('spinbutton', { name: 'Rows' }), { target: { value: '0' } });

		expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Copy' }).hasAttribute('disabled')).toBe(
			true,
		);
	});

	test('fill all lookups completely', async () => {
		jest.mocked(copySandboxRows).mockResolvedValue({ ok: true, problems: ['d.lookup was not copied. Reason.'] });
		await show({ start: 'd.source' });
		await choose('Copy from real', 'Fill lookups…');
		await click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Copy' }));

		expect(copySandboxRows).toHaveBeenCalledWith('shown', 'box', ['d.lookup'], 1000, true);
		expect(screen.getByRole('alert').textContent).toBe('d.lookup was not copied. Reason.');
	});

	test('what filling lookups does is shown on hover', async () => {
		await show({ start: 'd.source' });
		await click(button('Copy from real'));
		fireEvent.mouseOver(screen.getByRole('menuitem', { name: 'Fill lookups…' }));

		expect((await screen.findByRole('tooltip')).textContent).toMatch(
			/^Copy real rows into the tables and dictionaries/,
		);
	});

	test('cannot be copied when the config does not allow it, and the button says so', async () => {
		await show({ start: 'd.source', allowsRealData: false });

		expect(button('Copy from real').hasAttribute('disabled')).toBe(true);

		fireEvent.mouseOver(button('Copy from real').parentElement as HTMLElement);

		expect((await screen.findByRole('tooltip')).textContent).toBe(
			'Copying real rows is turned off in the ch-flow config.',
		);
	});

	test('are not read from a queue', async () => {
		await show({ start: 'd.queue' });
		await click(button('Copy from real'));

		expect(
			screen
				.getByRole('menuitem', { name: 'Not possible for Kafka: reading consumes its messages' })
				.getAttribute('aria-disabled'),
		).toBe('true');
	});
});

test('a sandbox that was removed can be opened again', async () => {
	await show({ start: 'd.source' });
	jest.mocked(readSandboxTable).mockResolvedValue({ ok: false, error: 'Gone.', gone: true });
	await selectNode('d.target');

	expect(screen.getByText(/^This sandbox no longer exists\./)).toBeTruthy();
	await click(screen.getByRole('button', { name: 'Open a new one' }));
	expect(onReopen).toHaveBeenCalled();
});

test('only the visible rows of a large table are rendered', async () => {
	const rows = Array.from({ length: 5000 }, (_, index) => [String(index), 'x', '2026-12-20']);
	jest.mocked(readSandboxTable).mockResolvedValue({ ok: true, data: makeData({ rows, rowIds: null }) });
	await show({ start: 'd.source' });

	expect(status()).toBe('5,000 rows');
	expect(screen.getAllByRole('row').length).toBeLessThan(50);

	const grid: HTMLElement = screen.getByLabelText('sandbox-rows');
	grid.scrollTop = 4990 * 26;
	fireEvent.scroll(grid);

	expect(screen.getByRole('cell', { name: '4999' })).toBeTruthy();
});

describe('pasting rows', () => {
	const header: string = '["id"]\n["UInt64"]\n';
	const pasted = async (text: string): Promise<void> => {
		await act(async () => paste(text));
	};

	test('inserts them right away, and keeps the rows not saved yet', async () => {
		await show({ start: 'd.source' });
		await addRow({ id: '9' });
		await pasted(`${header}[1]\n[2]\n`);

		expect(pasteSandboxRows).toHaveBeenCalledWith('box', 'd.source', { rows: `${header}[1]\n[2]\n` });
		expect(screen.getByRole('alert').textContent).toBe('2 rows inserted.');
		expect(status()).toContain('1 not saved');
		expect(readSandboxTable).toHaveBeenCalledTimes(2);
	});

	test('sends only the rows within the limit, and says how many were dropped', async () => {
		await show({ start: 'd.source', maxRows: 2 });
		await pasted(`${header}[1]\n[2]\n[3]\n`);

		expect(pasteSandboxRows).toHaveBeenCalledWith('box', 'd.source', { rows: `${header}[1]\n[2]\n` });
		expect(screen.getByRole('alert').textContent).toBe('2 rows inserted. 1 row dropped because of the row limit.');
	});

	test.each([
		['1\tone', /^Line 1 is not a complete JSON array/],
		[header, /^There are no rows/],
	])('sends nothing for %j', async (text, error) => {
		await show({ start: 'd.source' });
		await pasted(text);

		expect(pasteSandboxRows).not.toHaveBeenCalled();
		expect(screen.getByRole('alert').textContent).toMatch(error);
	});
});

describe('copying rows', () => {
	const writeText = jest.fn();
	const text: string = '["id"]\n["UInt64"]\n[1]\n[2]\n';

	beforeEach(() => {
		writeText.mockReset();
		Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
		jest.mocked(copySandboxText).mockResolvedValue({ ok: true, rows: text });
	});

	test('puts what ClickHouse wrote on the clipboard and says how much', async () => {
		await show({ start: 'd.source' });
		await click(button('Copy'));

		expect(copySandboxText).toHaveBeenCalledWith('box', 'd.source');
		expect(writeText).toHaveBeenCalledWith(text);
		expect(screen.getByText('2 rows copied to the clipboard as JSONCompactEachRowWithNamesAndTypes.')).toBeTruthy();
	});

	test('says when the clipboard cannot be written', async () => {
		jest.spyOn(console, 'error').mockImplementation(() => {});
		writeText.mockRejectedValue(new Error('denied'));
		await show({ start: 'd.source' });
		await click(button('Copy'));

		expect(screen.getByRole('alert').textContent).toBe('The rows could not be copied to the clipboard.');
	});
});

describe('the Paste button', () => {
	const text: string = '["id"]\n["UInt64"]\n[1]\n';

	const useClipboard = (clipboard: object | undefined): void => {
		Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
	};

	test('inserts what the clipboard holds', async () => {
		useClipboard({ readText: async () => text });
		await show({ start: 'd.source' });
		await click(button('Paste'));

		expect(pasteSandboxRows).toHaveBeenCalledWith('box', 'd.source', { rows: text });
		expect(screen.queryByRole('dialog')).toBeNull();
	});

	test.each([
		['is not available', undefined],
		['may not be read', { readText: () => Promise.reject(new Error('denied')) }],
	])('asks for the text when the clipboard %s', async (_, clipboard) => {
		useClipboard(clipboard);
		await show({ start: 'd.source' });
		await click(button('Paste'));

		fireEvent.change(screen.getByRole('textbox', { name: 'Rows to paste' }), { target: { value: text } });
		await click(screen.getByRole('button', { name: 'Insert rows' }));

		expect(pasteSandboxRows).toHaveBeenCalledWith('box', 'd.source', { rows: text });
	});
});
