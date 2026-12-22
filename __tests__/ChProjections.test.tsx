import { fireEvent, render, screen } from '@testing-library/react';
import ChProjections from '../app/components/ChProjections';

it('lists the names after the row is expanded and each query after its own arrow', () => {
	render(
		<table>
			<tbody>
				<ChProjections
					position={1}
					projections={[
						{ name: 'a', query: 'SELECT a', options: '' },
						{ name: 'b', query: 'SELECT b', options: '' },
					]}
				/>
			</tbody>
		</table>,
	);

	expect(screen.queryByText('a')).toBeNull();

	fireEvent.click(screen.getByLabelText('expand-projections'));

	expect(screen.getByText('a')).toBeTruthy();
	expect(screen.getByText('b')).toBeTruthy();
	expect(screen.queryByText('SELECT a')).toBeNull();

	fireEvent.click(screen.getByLabelText('expand-projection a'));

	expect(screen.getByText('SELECT a')).toBeTruthy();
	expect(screen.queryByText('SELECT b')).toBeNull();
});
