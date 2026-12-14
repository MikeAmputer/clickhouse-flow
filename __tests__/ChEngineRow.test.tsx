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
});
