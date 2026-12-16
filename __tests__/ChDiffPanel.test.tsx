import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ChDiffPanel, { DiffPanelContext, type OpenDiffPanel } from '../app/components/ChDiffPanel';
import ChTable, { type ChTableDefinitions, type ChTableDiffProps, type ChTableProps } from '../app/components/ChTable';

const makeTable = (diff: ChTableDiffProps): ChTableProps => ({
	diff,
	fullName: 'clicks',
	presentationName: 'clicks',
	engine: 'MergeTree',
	engineArguments: [],
	engineRowArguments: [],
	hasOwnData: true,
	hasStats: false,
	columns: [],
	partitionKey: '',
	sortingKey: 'id',
	primaryKey: 'id',
	samplingKey: '',
	refreshable: null,
	asSelect: null,
	createCommand: '',
	materializedViewsConfig: { renderMode: 'AS_SELECT' },
});

const definitions: ChTableDefinitions = {
	base: 'CREATE TABLE clicks (id UInt64) ENGINE = MergeTree ORDER BY id',
	target: 'CREATE TABLE clicks (id UInt32) ENGINE = MergeTree ORDER BY id',
};

const changed: ChTableDiffProps = { status: 'changed', label: 'changed: columns', changedRows: {}, definitions };

afterEach(cleanup);

describe('ChDiffPanel', () => {
	const onClose: jest.Mock = jest.fn();

	const renderPanel = (shown: ChTableDefinitions): void => {
		render(
			<ChDiffPanel
				table={makeTable(changed)}
				definitions={shown}
				names={{ base: 'prod', target: 'dev' }}
				onClose={onClose}
			/>,
		);
	};

	test('names the object, what changed and both databases', () => {
		renderPanel(definitions);

		const dialog = screen.getByRole('dialog');
		expect(dialog.textContent).toContain('clicks');
		expect(dialog.textContent).toContain('changed: columns');
		expect(dialog.textContent).toContain('prod');
		expect(dialog.textContent).toContain('dev');
	});

	test('shows both definitions with the differing words marked', async () => {
		renderPanel(definitions);

		const diff = await screen.findByLabelText('ch-diff');
		const marked: string[] = Array.from(diff.querySelectorAll('mark'), (mark) => mark.textContent ?? '');

		expect(marked).toEqual(['UInt64', 'UInt32']);
	});

	test('formats both definitions before comparing them', async () => {
		renderPanel({
			base: 'CREATE TABLE clicks (id UInt64) ENGINE = MergeTree ORDER BY id',
			target: 'CREATE TABLE\n\n  clicks   (id UInt64) ENGINE = MergeTree\nORDER BY id',
		});

		const diff = await screen.findByLabelText('ch-diff');

		expect(diff.querySelectorAll('mark')).toHaveLength(0);
	});

	test('says when the object does not exist on one side', () => {
		renderPanel({ base: null, target: definitions.target });

		expect(screen.getByRole('dialog').textContent).toContain('prod (does not exist)');
	});

	test('can be closed', async () => {
		renderPanel(definitions);
		await screen.findByLabelText('ch-diff');

		fireEvent.click(screen.getByRole('button', { name: 'close-diff' }));

		expect(onClose).toHaveBeenCalledTimes(1);
	});
});

describe('ChTable diff label', () => {
	const open: jest.Mock<void, [string]> = jest.fn();

	const renderTable = (diff: ChTableDiffProps, handler: OpenDiffPanel | null = open): void => {
		render(
			<DiffPanelContext.Provider value={handler}>
				<ChTable {...makeTable(diff)} />
			</DiffPanelContext.Provider>,
		);
	};

	test('opens the diff of its table on click', () => {
		renderTable(changed);

		fireEvent.click(screen.getByRole('button', { name: /view diff/ }));

		expect(open).toHaveBeenCalledWith('clicks');
	});

	test.each(['Enter', ' '])('opens the diff on "%s"', (key) => {
		renderTable(changed);

		fireEvent.keyDown(screen.getByRole('button', { name: /view diff/ }), { key });

		expect(open).toHaveBeenCalledWith('clicks');
	});

	test('does not let the click select the node', () => {
		const onNodeClick: jest.Mock = jest.fn();

		render(
			<div onClick={onNodeClick}>
				<DiffPanelContext.Provider value={open}>
					<ChTable {...makeTable(changed)} />
				</DiffPanelContext.Provider>
			</div>,
		);

		fireEvent.click(screen.getByRole('button', { name: /view diff/ }));

		expect(onNodeClick).not.toHaveBeenCalled();
	});

	test('is not a button without definitions', () => {
		renderTable({ ...changed, definitions: null });

		expect(screen.queryByRole('button', { name: /view diff/ })).toBeNull();
	});

	test('engine details stay collapsed until expanded, even when they changed', () => {
		renderTable({ ...changed, changedRows: { 'ORDER BY': 'id → user_id, id' } });

		expect(screen.queryByRole('table', { name: 'engine-info' })).toBeNull();

		fireEvent.click(screen.getAllByRole('button', { name: 'expand-table' }).at(-1) as HTMLElement);

		expect(screen.getByRole('table', { name: 'engine-info' }).textContent).toContain('id → user_id, id');
	});

	test.each(['added', 'removed', 'changed'] as const)('marks a column that is %s with a ribbon', (status) => {
		render(
			<ChTable
				{...makeTable(changed)}
				columns={[
					{ position: 1, name: 'id', type: 'UInt64', defaultKind: '', defaultExpression: '' },
					{
						position: 2,
						name: 'url',
						type: 'String',
						defaultKind: '',
						defaultExpression: '',
						diff: { status, previousType: null, hint: null },
					},
				]}
			/>,
		);

		const ribbons = document.querySelectorAll('[data-diff-ribbon]');

		expect(ribbons).toHaveLength(1);
		expect(ribbons[0].getAttribute('data-diff-ribbon')).toBe(status);
		expect(ribbons[0].closest('tr')?.textContent).toContain('url');
	});

	test('is not rendered for an unchanged table', async () => {
		renderTable({ status: 'same', label: null, changedRows: {}, definitions: null });

		await waitFor(() => expect(document.querySelector('[data-diff-label]')).toBeNull());
	});
});
