import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { getAppSettings, getAvailableDatabases, getDatabaseInfo, type DatabaseInfoResult } from '../app/actions';
import type { ChFlowProviderProps } from '../app/components/ChFlow';
import Home from '../app/page';

jest.mock('../app/actions', () => ({
	getAppSettings: jest.fn(),
	getAvailableDatabases: jest.fn(),
	getDatabaseInfo: jest.fn(),
}));

jest.mock('../app/components/ChFlow', () => ({
	__esModule: true,
	default: ({ dbConfigName, onLayoutReady }: ChFlowProviderProps) => (
		<div data-testid="flow" onClick={() => onLayoutReady(dbConfigName!)}>
			{dbConfigName ?? 'empty'}
		</div>
	),
}));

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

describe('Home', () => {
	beforeEach(() => {
		jest.mocked(getAvailableDatabases).mockResolvedValue(['healthy', 'broken']);
		jest.mocked(getAppSettings).mockResolvedValue({
			exportConfig: { format: 'PDF', padding: 20 },
			canvasConfig: { snapToGrid: true, gridSize: 15, backgroundColor: '#e0e0dc', autoFitView: true },
			materializedViewsConfig: { renderMode: 'AS_SELECT' },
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
