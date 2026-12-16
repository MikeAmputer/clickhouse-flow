import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import ComparisonSummary, { type ComparisonSummaryProps } from '../app/components/ComparisonSummary';

describe('ComparisonSummary', () => {
	const show = (overrides: Partial<ComparisonSummaryProps> = {}): ComparisonSummaryProps => {
		const props: ComparisonSummaryProps = {
			summary: { added: 2, removed: 0, changed: 12, environment: 1 },
			focusedStatus: null,
			matchCount: 0,
			activeIndex: 0,
			onSelect: jest.fn(),
			onNext: jest.fn(),
			onPrevious: jest.fn(),
			onClose: jest.fn(),
			...overrides,
		};

		render(<ComparisonSummary {...props} />);

		return props;
	};

	afterEach(cleanup);

	test.each([
		['2 added', 'added'],
		['12 changed', 'changed'],
		['1 environment only', 'environment'],
	])('clicking "%s" selects %s', (name, status) => {
		const props = show();

		fireEvent.click(screen.getByRole('button', { name }));

		expect(props.onSelect).toHaveBeenCalledWith(status);
	});

	test('a count of zero cannot be clicked', () => {
		const props = show();
		const button = screen.getByRole<HTMLButtonElement>('button', { name: '0 removed' });

		fireEvent.click(button);

		expect(button.disabled).toBe(true);
		expect(props.onSelect).not.toHaveBeenCalled();
	});

	test('environment is listed only when there is any', () => {
		show({ summary: { added: 1, removed: 0, changed: 0, environment: 0 } });

		expect(screen.queryByRole('button', { name: /environment/ })).toBeNull();
	});

	test('says so when there are no differences', () => {
		show({ summary: { added: 0, removed: 0, changed: 0, environment: 0 } });

		expect(screen.getByLabelText('comparison-summary').textContent).toBe('No differences');
	});

	test('there are no navigation controls until a count is focused', () => {
		show();

		expect(screen.queryByLabelText('focus-count')).toBeNull();
		expect(screen.queryByRole('button', { name: 'next-table' })).toBeNull();
	});

	test('the focused count is pressed and shows the position among its tables', () => {
		show({ focusedStatus: 'changed', matchCount: 12, activeIndex: 2 });

		expect(screen.getByRole('button', { name: '12 changed' }).getAttribute('aria-pressed')).toBe('true');
		expect(screen.getByRole('button', { name: '2 added' }).getAttribute('aria-pressed')).toBe('false');
		expect(screen.getByLabelText('focus-count').textContent).toBe('3 / 12');
	});

	test.each([
		['next-table', 'onNext'],
		['previous-table', 'onPrevious'],
		['close-focus', 'onClose'],
	] as const)('%s calls %s', (name, handler) => {
		const props = show({ focusedStatus: 'changed', matchCount: 12 });

		fireEvent.click(screen.getByRole('button', { name }));

		expect(props[handler]).toHaveBeenCalledTimes(1);
	});
});
