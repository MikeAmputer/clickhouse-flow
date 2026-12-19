import { render, screen, within, fireEvent, type RenderResult } from '@testing-library/react';
import '@testing-library/jest-dom';
import ChTable, { type ChTableProps } from '../app/components/ChTable';
import ChTableHeader, { type ChTableHeaderProps } from '../app/components/ChTableHeader';
import { SearchContext, type SearchContextValue } from '../app/components/ChSearch';
import { findMatches } from '../app/utils/search';

jest.mock('../app/components/ChTableHeader', () => ({
	__esModule: true,
	default: jest.fn(jest.requireActual('../app/components/ChTableHeader').default),
}));

const makeTable = (
	name: string,
	columns: string[],
	engine: string = 'MergeTree',
	asSelect: string = 'SELECT 1',
): ChTableProps => ({
	fullName: `db.${name}`,
	presentationName: name,
	engine,
	engineArguments: [],
	engineRowArguments: [],
	hasOwnData: true,
	hasStats: false,
	columns: columns.map((column, index) => ({
		position: index + 1,
		name: column,
		type: 'String',
		defaultKind: '',
		defaultExpression: '',
	})),
	partitionKey: '',
	sortingKey: 'id',
	primaryKey: 'id',
	samplingKey: '',
	refreshable: null,
	asSelect: engine === 'MaterializedView' ? asSelect : null,
	createCommand: '',
	materializedViewsConfig: { renderMode: 'AS_SELECT' },
});

const tables: ChTableProps[] = [
	makeTable('users', ['id', 'country']),
	makeTable('countries', ['id', 'name']),
	makeTable('events', ['id', 'url']),
	makeTable('daily_mv', ['id', 'country_id'], 'MaterializedView', 'SELECT id, country_id FROM users'),
];

const search = (query: string, activeTable: string | null = null): SearchContextValue => ({
	query,
	matches: findMatches(tables, query),
	activeTable,
});

const canvas = (value: SearchContextValue): React.ReactElement => (
	<SearchContext.Provider value={value}>
		{tables.map((table) => (
			<div key={table.fullName} data-testid={table.presentationName}>
				<ChTable {...table} />
			</div>
		))}
	</SearchContext.Provider>
);

const renderedTables = (): string[] =>
	jest.mocked(ChTableHeader).mock.calls.map(([props]: [ChTableHeaderProps, ...unknown[]]) => props.name);

const update = (view: RenderResult, value: SearchContextValue): string[] => {
	jest.mocked(ChTableHeader).mockClear();
	view.rerender(canvas(value));

	return renderedTables();
};

const container = (name: string): HTMLElement => within(screen.getByTestId(name)).getByLabelText('ch-table-container');

const marks = (name: string): (string | null)[] =>
	[...container(name).querySelectorAll('mark')].map((mark) => mark.textContent);

describe('ChTable during a search', () => {
	it('renders the contents of matching tables only', () => {
		const view: RenderResult = render(canvas(search('')));

		expect(update(view, search('country'))).toEqual(['users', 'daily_mv']);
		expect(update(view, search('countr'))).toEqual(['users', 'countries', 'daily_mv']);
		expect(update(view, search('url'))).toEqual(['users', 'countries', 'events', 'daily_mv']);
		expect(update(view, search(''))).toEqual(['events']);
	});

	it('renders no contents when only the active match changes', () => {
		const value: SearchContextValue = search('countr', 'db.users');
		const view: RenderResult = render(canvas(value));

		expect(container('users')).toHaveStyle({ outline: '4px solid #ff6d00' });
		expect(container('countries')).toHaveStyle({ outline: '4px solid #ffb300' });

		expect(update(view, { ...value, activeTable: 'db.countries' })).toEqual([]);

		expect(container('users')).toHaveStyle({ outline: '4px solid #ffb300' });
		expect(container('countries')).toHaveStyle({ outline: '4px solid #ff6d00' });
	});

	it('renders no contents when a table is rendered again with the same data, as while dragging', () => {
		const value: SearchContextValue = search('');
		const view: RenderResult = render(canvas(value));

		expect(update(view, value)).toEqual([]);
	});

	it('dims the other tables and restores them afterwards', () => {
		const view: RenderResult = render(canvas(search('countr')));

		expect(container('events')).toHaveStyle({ opacity: '0.25' });
		expect(container('events')).not.toHaveAttribute('data-search-match');
		expect(container('users')).toHaveStyle({ opacity: '1' });
		expect(container('users')).toHaveAttribute('data-search-match', 'true');

		update(view, search(''));

		expect(container('events')).toHaveStyle({ opacity: '1' });
		expect(container('users')).toHaveStyle({ opacity: '1' });
		expect(container('users')).not.toHaveAttribute('data-search-match');
	});

	it('marks the matching text, and follows the query as it is typed', () => {
		const view: RenderResult = render(canvas(search('countr')));

		expect([marks('users'), marks('countries'), marks('events')]).toEqual([['countr'], ['countr'], []]);

		update(view, search('country'));

		expect([marks('users'), marks('countries'), marks('events')]).toEqual([['country'], [], []]);

		update(view, search(''));

		expect(marks('users')).toEqual([]);
	});

	it('marks the matching text in the SQL of a materialized view', () => {
		const view: RenderResult = render(canvas(search('country')));

		expect(marks('daily_mv')).toEqual([]);

		fireEvent.click(within(container('daily_mv')).getAllByRole('button', { name: 'expand-table' })[0]);

		expect(marks('daily_mv')).toEqual(['country']);

		update(view, search('country_id'));

		expect(marks('daily_mv')).toEqual(['country_id']);

		update(view, search(''));

		expect(marks('daily_mv')).toEqual([]);
	});

	it('notes matching columns that are not shown', () => {
		render(canvas(search('country')));

		expect(within(container('daily_mv')).getByText('1 column match')).toBeInTheDocument();
		expect(within(container('users')).queryByText('1 column match')).toBeNull();

		fireEvent.click(within(container('users')).getAllByRole('button', { name: 'expand-table' })[0]);

		expect(within(container('users')).getByText('1 column match')).toBeInTheDocument();
	});

	it('colors matching rows and evens out the others in a matching table', () => {
		const view: RenderResult = render(canvas(search('country')));
		const cells = (name: string): (string | undefined)[] =>
			[...container(name).querySelectorAll<HTMLElement>('.ch-column td')].map((cell) => cell.style.backgroundColor);

		expect(cells('users')).toEqual([
			'rgb(235, 235, 235)',
			'rgb(235, 235, 235)',
			'rgb(255, 224, 130)',
			'rgb(255, 224, 130)',
		]);
		expect(cells('events')).toEqual(['', '', '', '']);

		update(view, search(''));

		expect(cells('users')).toEqual(['', '', '', '']);
	});
});
