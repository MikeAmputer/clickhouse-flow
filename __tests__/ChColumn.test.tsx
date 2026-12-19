import { fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import ChColumn, { type ChColumnProps, type ChColumnViewProps } from '@/app/components/ChColumn';
import { toColumnProps, toRetypedColumnProps } from '@/app/utils/columnProps';

const source = (type: string): Pick<ChColumnProps, 'name' | 'type' | 'defaultKind' | 'defaultExpression'> => ({
	name: 'tags',
	type,
	defaultKind: '',
	defaultExpression: '',
});

const nested: ChColumnProps = toColumnProps(source('Nested(key String, items Nested(sku String))'), 1);

const renderColumn = (props: ChColumnViewProps): void => {
	render(
		<table>
			<tbody>
				<ChColumn {...props} />
			</tbody>
		</table>,
	);
};

const arrows = (): HTMLElement[] => screen.queryAllByRole('button', { name: 'expand-nested' });

describe('ChColumn', () => {
	it('has no arrow when the column is not a Nested', () => {
		renderColumn(toColumnProps(source('String'), 1));

		expect(arrows()).toEqual([]);
	});

	it('shows the fields of a Nested only after the arrow is clicked', () => {
		renderColumn(nested);

		expect(screen.getByText('Nested(…)')).toBeInTheDocument();
		expect(screen.queryByText('key')).toBeNull();

		fireEvent.click(arrows()[0]);

		expect(screen.getByText('key')).toBeInTheDocument();
		expect(arrows()[0]).toHaveAttribute('aria-expanded', 'true');
		expect(screen.queryByText('sku')).toBeNull();

		fireEvent.click(arrows()[1]);

		expect(screen.getByText('sku')).toBeInTheDocument();

		fireEvent.click(arrows()[0]);

		expect(arrows()[0]).toHaveAttribute('aria-expanded', 'false');
	});

	it('shows the full type when the shortened one is hovered', async () => {
		renderColumn(nested);

		fireEvent.mouseOver(screen.getByText('Nested(…)'));

		expect((await screen.findByRole('tooltip')).textContent).toBe(
			'Nested(\n    key String,\n    items Nested(\n        sku String\n    )\n)',
		);
	});

	it('styles fields apart from columns, with a guide line for each level', () => {
		renderColumn(nested);
		fireEvent.click(arrows()[0]);
		fireEvent.click(arrows()[1]);

		const describeRow = (text: string): [className: string | undefined, guides: number | undefined] => {
			const row: HTMLElement | null = screen.getByText(text).closest('tr');

			return [row?.className, row?.querySelectorAll('[data-nested-guide]').length];
		};

		expect(['tags', 'key', 'sku'].map(describeRow)).toEqual([
			['ch-column', 0],
			['ch-nested-field', 1],
			['ch-nested-field', 2],
		]);
	});

	it('is expanded from the start when its fields changed', () => {
		renderColumn(toRetypedColumnProps('Nested(a UInt32, b String)', source('Nested(a UInt64, b String)'), 1));

		const rows: HTMLElement[] = within(screen.getByRole('table', { name: 'nested-fields' })).getAllByRole('row');

		expect(rows.map((row) => [row.textContent, row.dataset.diff])).toEqual([
			['aUInt32 → UInt64', 'changed'],
			['bString', undefined],
		]);
	});

	it('tells about matching fields while they are hidden', () => {
		renderColumn({ ...nested, highlight: 'sku' });

		expect(screen.getByText('1 field matches')).toBeInTheDocument();

		fireEvent.click(arrows()[0]);

		expect(screen.getAllByText('1 field matches')).toHaveLength(1);

		fireEvent.click(arrows()[1]);

		expect(screen.queryByText('1 field matches')).toBeNull();
		expect(screen.getByText('sku').tagName).toBe('MARK');
	});

	it('tells about matching values of a long Enum while they are hidden', () => {
		const type = "Enum8('warehouse' = 1, 'in transit' = 2, 'delivered' = 3)";

		renderColumn({ ...toColumnProps(source(type), 1), highlight: 'transit' });

		expect(screen.getByText('1 value matches')).toBeInTheDocument();

		fireEvent.click(arrows()[0]);

		expect(screen.getByText('transit').tagName).toBe('MARK');
	});

	it('highlights a matching value inside a short Enum', () => {
		renderColumn({ ...toColumnProps(source("Enum8('new' = 1, 'paid' = 2)"), 1), highlight: 'paid' });

		expect(arrows()).toEqual([]);
		expect(screen.getByText('paid').tagName).toBe('MARK');
	});
});
