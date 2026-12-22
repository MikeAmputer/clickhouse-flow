import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
	getAppSettings,
	getAvailableDatabases,
	getComparisonInfo,
	getDatabaseInfo,
	type ComparisonInfoResult,
	type ComparisonSideInfo,
	type DatabaseInfoResult,
} from '../app/actions';
import type { ChFlowProviderProps } from '../app/components/ChFlow';
import type { ChTable } from '../app/db/tables';
import { closeSandbox, openSandbox } from '../app/sandbox/actions';
import Home from '../app/page';

jest.mock('../app/actions', () => ({
	getAppSettings: jest.fn(),
	getAvailableDatabases: jest.fn(),
	getDatabaseInfo: jest.fn(),
	getComparisonInfo: jest.fn(),
}));

jest.mock('../app/sandbox/actions', () => ({ openSandbox: jest.fn(), closeSandbox: jest.fn() }));

jest.mock('../app/components/ChFlow', () => {
	const { createPortal } = jest.requireActual<typeof import('react-dom')>('react-dom');

	return {
		__esModule: true,
		default: ({
			dbConfigName,
			summary,
			summarySlot,
			sandboxSelection,
			onSandboxOpen,
			onLayoutReady,
		}: ChFlowProviderProps) => (
			<>
				{Array.from(sandboxSelection?.roles.keys() ?? [], (name) => (
					<button key={name} onClick={() => onSandboxOpen?.(name)}>{`open ${name}`}</button>
				))}
				<div data-testid="flow" onClick={() => onLayoutReady(dbConfigName!)}>
					{dbConfigName ?? 'empty'}
				</div>
				{summary &&
					summarySlot &&
					createPortal(
						<div aria-label="comparison-summary">
							{`${summary.added} added${summary.removed} removed${summary.changed} changed`}
						</div>,
						summarySlot,
					)}
			</>
		),
	};
});

const success: DatabaseInfoResult = {
	ok: true,
	info: {
		tables: [],
		columns: [],
		presentationDatabase: 'flow',
		respectJoins: true,
		joinEdgeStyle: 'COMMON',
		distributedEdgeStyle: 'DOTTED',
		engineArgumentsStyle: 'SHORTEN_LONG',
	},
};

const failure: DatabaseInfoResult = { ok: false, error: 'The database server refused the connection.' };

const selector = (): HTMLElement => screen.getByRole('combobox');

const selectDatabase = async (name: string): Promise<void> => {
	fireEvent.mouseDown(selector());

	await act(async () => {
		fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name }));
	});
};

const renderHome = async (): Promise<void> => {
	await act(async () => {
		render(<Home />);
	});
};

describe('Home comparison', () => {
	const side = (database: string, tableNames: string[]): ComparisonSideInfo => ({
		databases: [database],
		info: {
			...(success as Extract<DatabaseInfoResult, { ok: true }>).info,
			tables: tableNames.map((name) => ({
				database,
				name,
				uuid: '',
				engine: 'MergeTree',
				engineFull: 'MergeTree ORDER BY id',
				createCommand: `CREATE TABLE ${database}.${name} (id UInt64) ENGINE = MergeTree ORDER BY id`,
				asSelect: null,
				hasOwnData: true,
				hasStats: false,
				partitionKey: '',
				sortingKey: 'id',
				primaryKey: 'id',
				samplingKey: '',
			})),
		},
	});

	const compared = (base: string, target: string): ComparisonInfoResult => ({
		ok: true,
		base: side(base, ['orders', 'legacy']),
		target: side(target, ['orders', 'clicks', 'views']),
	});

	const select = async (label: string, name: string): Promise<void> => {
		fireEvent.mouseDown(screen.getByRole('combobox', { name: label }));

		await act(async () => {
			fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name }));
		});
	};

	const optionsOf = (label: string): string[] => {
		fireEvent.mouseDown(screen.getByRole('combobox', { name: label }));

		const listbox = screen.getByRole('listbox');
		const names: string[] = within(listbox)
			.getAllByRole('option')
			.map((option) => option.textContent ?? '');

		fireEvent.keyDown(listbox, { key: 'Escape' });

		return names;
	};

	const click = async (name: string): Promise<void> => {
		await act(async () => {
			fireEvent.click(screen.getByRole('button', { name }));
		});
	};

	const startComparison = async (): Promise<void> => {
		await renderHome();
		await select('Database', 'prod');
		await click('Add to comparison');
		await select('Compare with', 'dev');
	};

	describe('when cancelling fails', () => {
		beforeEach(async () => {
			await startComparison();
			jest.mocked(getDatabaseInfo).mockResolvedValueOnce(failure);
			await click('Cancel comparison');
		});

		test('reports the error', () => {
			expect(screen.getByRole('alert').textContent).toContain('Could not load "prod"');
		});

		test('keeps both databases selected', () => {
			expect(screen.getByRole('combobox', { name: 'Database' }).textContent).toBe('prod');
			expect(screen.getByRole('combobox', { name: 'Compare with' }).textContent).toBe('dev');
		});

		test('keeps the summary of the comparison that is still shown', () => {
			expect(screen.getByLabelText('comparison-summary')).toBeTruthy();
		});

		test('can be retried', async () => {
			await click('Cancel comparison');

			expect(screen.queryByRole('combobox', { name: 'Compare with' })).toBeNull();
			expect(screen.queryByLabelText('comparison-summary')).toBeNull();
			expect(screen.getByRole('button', { name: 'Add to comparison' })).toBeTruthy();
		});
	});

	beforeEach(() => {
		jest.mocked(getAvailableDatabases).mockResolvedValue(['prod', 'dev', 'staging']);
		jest.mocked(getAppSettings).mockResolvedValue({
			exportConfig: { format: 'PDF', padding: 20 },
			canvasConfig: { snapToGrid: true, gridSize: 15, backgroundColor: '#e0e0dc', autoFitView: true },
			materializedViewsConfig: { renderMode: 'AS_SELECT' },
			sandboxEnabled: false,
			sandboxAllowsRealData: true,
			sandboxMaxRows: 1000,
		});
		jest.mocked(getDatabaseInfo).mockResolvedValue(success);
		jest
			.mocked(getComparisonInfo)
			.mockImplementation(async (base: string, target: string): Promise<ComparisonInfoResult> =>
				compared(base, target),
			);
	});

	afterEach(() => {
		cleanup();
		jest.restoreAllMocks();
	});

	test('the button is hidden until a database is selected', async () => {
		await renderHome();

		expect(screen.queryByRole('button', { name: 'Add to comparison' })).toBeNull();

		await select('Database', 'prod');

		expect(screen.getByRole('button', { name: 'Add to comparison' })).toBeTruthy();
	});

	test('the button is hidden when there is nothing to compare with', async () => {
		jest.mocked(getAvailableDatabases).mockResolvedValue(['prod']);

		await renderHome();
		await select('Database', 'prod');

		expect(screen.queryByRole('button', { name: 'Add to comparison' })).toBeNull();
	});

	test('the button adds a second selector and turns into a cancel button', async () => {
		await renderHome();
		await select('Database', 'prod');
		await click('Add to comparison');

		expect(screen.getByRole('combobox', { name: 'Compare with' })).toBeTruthy();
		expect(screen.getByRole('button', { name: 'Cancel comparison' })).toBeTruthy();
		expect(screen.queryByRole('button', { name: 'Add to comparison' })).toBeNull();
		expect(getComparisonInfo).not.toHaveBeenCalled();
	});

	test('the second selector leaves out the selected database', async () => {
		await renderHome();
		await select('Database', 'prod');
		await click('Add to comparison');

		expect(optionsOf('Compare with')).toEqual(['dev', 'staging']);
	});

	test('selecting the second database starts the comparison', async () => {
		await startComparison();

		expect(getComparisonInfo).toHaveBeenCalledWith('prod', 'dev');
		await waitFor(() => expect(screen.getByTestId('flow').textContent).toBe('prod vs dev'));
		expect(screen.getByLabelText('comparison-summary').textContent).toBe('2 added1 removed0 changed');
	});

	test('changing the first database compares it with the same second one', async () => {
		await startComparison();
		await select('Database', 'staging');

		expect(getComparisonInfo).toHaveBeenLastCalledWith('staging', 'dev');
		expect(screen.getByTestId('flow').textContent).toBe('staging vs dev');
	});

	test('changing the second database compares with the new one', async () => {
		await startComparison();
		await select('Compare with', 'staging');

		expect(getComparisonInfo).toHaveBeenLastCalledWith('prod', 'staging');
		expect(screen.getByTestId('flow').textContent).toBe('prod vs staging');
	});

	test('cancelling returns to the first database alone', async () => {
		await startComparison();
		await click('Cancel comparison');

		expect(screen.getByTestId('flow').textContent).toBe('prod');
		expect(screen.queryByRole('combobox', { name: 'Compare with' })).toBeNull();
		expect(screen.queryByLabelText('comparison-summary')).toBeNull();
		expect(screen.getByRole('button', { name: 'Add to comparison' })).toBeTruthy();
	});

	test('cancelling before a second database is selected loads nothing', async () => {
		await renderHome();
		await select('Database', 'prod');
		await click('Add to comparison');
		await click('Cancel comparison');

		expect(getDatabaseInfo).toHaveBeenCalledTimes(1);
		expect(screen.getByTestId('flow').textContent).toBe('prod');
	});

	test('flipping swaps the two databases and compares them again', async () => {
		await startComparison();
		await click('Flip databases');

		expect(getComparisonInfo).toHaveBeenLastCalledWith('dev', 'prod');

		await click('Flip databases');

		expect(getComparisonInfo).toHaveBeenLastCalledWith('prod', 'dev');
	});

	test('flipping is disabled until the second database is selected', async () => {
		await startComparison();
		await click('Cancel comparison');
		await click('Add to comparison');

		expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Flip databases' }).disabled).toBe(true);
	});

	test('there is no flip button outside of a comparison', async () => {
		await startComparison();
		await click('Cancel comparison');

		expect(screen.queryByRole('button', { name: 'Flip databases' })).toBeNull();
	});

	test('a comparison that finishes after being cancelled is discarded', async () => {
		let resolve: (result: ComparisonInfoResult) => void = () => {};
		jest.mocked(getComparisonInfo).mockReturnValue(
			new Promise<ComparisonInfoResult>((done) => {
				resolve = done;
			}),
		);

		await startComparison();
		await click('Cancel comparison');
		await act(async () => {
			resolve(compared('prod', 'dev'));
		});

		expect(screen.getByTestId('flow').textContent).toBe('prod');
		expect(screen.queryByLabelText('comparison-summary')).toBeNull();
	});

	test('a failed comparison shows why and keeps the first database on the canvas', async () => {
		jest
			.mocked(getComparisonInfo)
			.mockResolvedValue({ ok: false, error: 'Could not load "dev". The database server refused the connection.' });

		await startComparison();

		expect(screen.getByRole('alert').textContent).toBe(
			'Could not compare "prod" with "dev". Could not load "dev". The database server refused the connection.',
		);
		expect(screen.getByTestId('flow').textContent).toBe('prod');
		expect(screen.getByRole('combobox', { name: 'Compare with' }).textContent).toBe('Compare with');
	});
});

describe('Home sandbox', () => {
	const object = (name: string, engine: string, createCommand: string, asSelect: string | null): ChTable => ({
		database: 'flow',
		name,
		uuid: '',
		engine,
		engineFull: '',
		createCommand,
		asSelect,
		hasOwnData: true,
		hasStats: false,
		partitionKey: '',
		sortingKey: '',
		primaryKey: '',
		samplingKey: '',
	});

	const enable = (sandboxEnabled: boolean): void => {
		jest.mocked(getAppSettings).mockResolvedValue({
			exportConfig: { format: 'PDF', padding: 20 },
			canvasConfig: { snapToGrid: true, gridSize: 15, backgroundColor: '#e0e0dc', autoFitView: true },
			materializedViewsConfig: { renderMode: 'AS_SELECT' },
			sandboxEnabled,
			sandboxAllowsRealData: true,
			sandboxMaxRows: 1000,
		});
	};

	const click = async (name: string): Promise<void> => {
		await act(async () => {
			fireEvent.click(screen.getByRole('button', { name }));
		});
	};

	beforeEach(() => {
		enable(true);
		jest.mocked(getAvailableDatabases).mockResolvedValue(['first', 'second']);
		jest.mocked(getDatabaseInfo).mockResolvedValue({
			ok: true,
			info: {
				...(success as Extract<DatabaseInfoResult, { ok: true }>).info,
				tables: [
					object('orders', 'MergeTree', 'CREATE TABLE flow.orders (id UInt64) ENGINE = MergeTree', null),
					object(
						'totals',
						'View',
						'CREATE VIEW flow.totals (id UInt64) AS SELECT id FROM flow.orders',
						'SELECT id FROM flow.orders',
					),
				],
			},
		});
		jest.mocked(openSandbox).mockResolvedValue({ ok: true, sandbox: { id: 'box', objects: [] } });
		jest.mocked(closeSandbox).mockResolvedValue({ ok: true });
	});

	test('is not offered while it is off', async () => {
		enable(false);
		await renderHome();
		await selectDatabase('first');

		expect(screen.queryByRole('button', { name: /^open / })).toBeNull();
	});

	test('replaces the comparison button until it is closed', async () => {
		await renderHome();
		await selectDatabase('first');
		await click('open flow.orders');

		expect(openSandbox).toHaveBeenCalledWith('first', 'flow.orders');
		expect(screen.getByText('Sandbox: orders')).toBeTruthy();
		expect(screen.queryByRole('button', { name: 'Add to comparison' })).toBeNull();

		await click('Close sandbox');

		expect(closeSandbox).toHaveBeenCalledWith('box');
		expect(screen.queryByText('Sandbox: orders')).toBeNull();
		expect(screen.getByRole('button', { name: 'Add to comparison' })).toBeTruthy();
	});

	test('closes when another database is loaded', async () => {
		await renderHome();
		await selectDatabase('first');
		await click('open flow.totals');
		await selectDatabase('second');

		expect(closeSandbox).toHaveBeenCalledWith('box');
		expect(screen.queryByText(/^Sandbox:/)).toBeNull();
	});
});

describe('Home', () => {
	beforeEach(() => {
		jest.mocked(getAvailableDatabases).mockResolvedValue(['healthy', 'broken']);
		jest.mocked(getAppSettings).mockResolvedValue({
			exportConfig: { format: 'PDF', padding: 20 },
			canvasConfig: { snapToGrid: true, gridSize: 15, backgroundColor: '#e0e0dc', autoFitView: true },
			materializedViewsConfig: { renderMode: 'AS_SELECT' },
			sandboxEnabled: false,
			sandboxAllowsRealData: true,
			sandboxMaxRows: 1000,
		});
		jest
			.mocked(getDatabaseInfo)
			.mockImplementation(async (name: string): Promise<DatabaseInfoResult> => (name === 'broken' ? failure : success));
	});

	afterEach(() => {
		cleanup();
		jest.restoreAllMocks();
	});

	test('covers the canvas until the selected database is laid out', async () => {
		let resolve: (result: DatabaseInfoResult) => void = () => {};
		jest.mocked(getDatabaseInfo).mockReturnValue(
			new Promise<DatabaseInfoResult>((done) => {
				resolve = done;
			}),
		);

		await renderHome();
		expect(screen.queryByRole('progressbar')).toBeNull();

		await selectDatabase('healthy');
		expect(screen.getByRole('progressbar')).toBeTruthy();

		await act(async () => {
			resolve(success);
		});
		expect(screen.getByRole('progressbar')).toBeTruthy();

		fireEvent.click(screen.getByTestId('flow'));
		expect(screen.queryByRole('progressbar')).toBeNull();
	});

	test('uncovers the canvas when loading fails', async () => {
		await renderHome();
		await selectDatabase('broken');

		expect(screen.queryByRole('progressbar')).toBeNull();
	});

	test('shows why a database failed to load and keeps the selector usable', async () => {
		await renderHome();
		await selectDatabase('broken');

		expect(screen.getByRole('alert').textContent).toBe(
			'Could not load "broken". The database server refused the connection.',
		);
		expect(selector().textContent).toBe('Database');

		await selectDatabase('healthy');

		await waitFor(() => expect(screen.getByTestId('flow').textContent).toBe('healthy'));
		expect(screen.queryByRole('alert')).toBeNull();
		expect(selector().textContent).toBe('healthy');
	});

	test('keeps the loaded database after a failure and allows a retry', async () => {
		await renderHome();
		await selectDatabase('healthy');
		await selectDatabase('broken');

		expect(screen.getByTestId('flow').textContent).toBe('healthy');
		expect(selector().textContent).toBe('healthy');

		await selectDatabase('broken');

		expect(getDatabaseInfo).toHaveBeenCalledTimes(3);
		expect(screen.getByRole('alert')).toBeTruthy();
	});

	test('shows an error when the server action itself fails', async () => {
		jest.spyOn(console, 'error').mockImplementation(() => {});
		jest.mocked(getDatabaseInfo).mockRejectedValue(new Error('Failed to fetch'));

		await renderHome();
		await selectDatabase('healthy');

		expect(screen.getByRole('alert').textContent).toBe('Could not load "healthy". An unexpected error occurred.');
		expect(selector().textContent).toBe('Database');
	});

	test('the error can be dismissed', async () => {
		await renderHome();
		await selectDatabase('broken');

		fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Close' }));

		expect(screen.queryByRole('alert')).toBeNull();
	});
});
