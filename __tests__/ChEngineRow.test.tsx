import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import ChEngineRow from '@/app/components/ChEngineRow';

describe('ChEngineRow', () => {
	it('puts every value of a list on its own line within one row', () => {
		render(
			<table>
				<tbody>
					<ChEngineRow position={1} name="ENGINE ARGUMENTS" value={["'developer'", "'developer'", 'rand()']} />
				</tbody>
			</table>,
		);

		expect(screen.getAllByRole('row')).toHaveLength(1);
		expect(screen.getByText('ENGINE ARGUMENTS')).toBeInTheDocument();
		expect(screen.getAllByText("'developer'")).toHaveLength(2);
		expect(screen.getByText('rand()')).toBeInTheDocument();
	});

	it('explains a value with a hint on hover', () => {
		render(
			<table>
				<tbody>
					<ChEngineRow position={1} name="last modified" value="2026-01-02 03:04:05 UTC" hint="local time" />
				</tbody>
			</table>,
		);

		expect(screen.getByText('2026-01-02 03:04:05 UTC')).toHaveAttribute('aria-label', 'local time');
	});

	it('shows a plain value when there is no hint', () => {
		render(
			<table>
				<tbody>
					<ChEngineRow position={1} name="rows" value="42" />
				</tbody>
			</table>,
		);

		expect(screen.getByText('42')).not.toHaveAttribute('aria-label');
	});
});
