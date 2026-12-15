import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import type { NodeProps } from '@xyflow/react';
import ChStatsNode, { type ChStatsNode as ChStatsNodeType, type ChStatsNodeData } from '@/app/components/ChStatsNode';
import { SearchContext } from '@/app/components/ChSearch';
import type { SearchMatches } from '@/app/utils/search';

const deleteElements: jest.Mock = jest.fn();

jest.mock('@xyflow/react', () => ({
	useReactFlow: () => ({ deleteElements }),
	Handle: () => null,
	Position: { Left: 'left' },
}));

const renderNode = (data: ChStatsNodeData, matches: SearchMatches | null = null): void => {
	render(
		<SearchContext.Provider value={{ query: matches ? 'events' : '', matches, activeTable: null }}>
			<ChStatsNode {...({ id: 'stats:db.events', data } as unknown as NodeProps<ChStatsNodeType>)} />
		</SearchContext.Provider>,
	);
};

describe('ChStatsNode', () => {
	afterEach(() => {
		deleteElements.mockClear();
	});

	it('shows the stats lines', () => {
		renderNode({
			title: 'stats: events',
			status: 'ready',
			lines: [{ label: 'rows', value: '42' }],
			error: null,
		});

		expect(screen.getByText('stats: events')).toBeInTheDocument();
		expect(screen.getByText('rows')).toBeInTheDocument();
		expect(screen.getByText('42')).toBeInTheDocument();
	});

	it('shows a spinner while loading and the reason when loading fails', () => {
		renderNode({ title: 'stats: events', status: 'loading', lines: [], error: null });
		expect(screen.getByRole('progressbar')).toBeInTheDocument();

		renderNode({
			title: 'stats: events',
			status: 'error',
			lines: [],
			error: 'The database server refused the connection.',
		});
		expect(screen.getByText('The database server refused the connection.')).toBeInTheDocument();
	});

	it.each([
		[
			'is dimmed while searching, even when the table name matches',
			{ tables: new Set(['db.events']), columns: new Map() },
			'0.25',
		],
		['is not dimmed without a search', null, '1'],
	])('%s', (_, matches: SearchMatches | null, opacity: string) => {
		renderNode({ title: 'stats: events', status: 'empty', lines: [], error: null }, matches);

		expect(screen.getByLabelText('ch-stats-container')).toHaveStyle({ opacity });
	});

	it('removes itself when closed', () => {
		renderNode({ title: 'stats: events', status: 'empty', lines: [], error: null });

		fireEvent.click(screen.getByRole('button', { name: 'close-stats' }));

		expect(deleteElements).toHaveBeenCalledWith({ nodes: [{ id: 'stats:db.events' }] });
	});
});
