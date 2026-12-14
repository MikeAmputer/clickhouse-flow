import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import ChEngineHeader from '@/app/components/ChEngineHeader';

function renderHeader(engineName: string, engineArguments: string[]): HTMLElement {
	const { container } = render(
		<table>
			<tbody>
				<ChEngineHeader
					engineName={engineName}
					engineArguments={engineArguments}
					hasOwnData={true}
					hasEngineKeys={false}
					openState={[false, jest.fn()]}
					refreshable={null}
				/>
			</tbody>
		</table>,
	);

	return container;
}

describe('ChEngineHeader', () => {
	it('shows hidden arguments on hover over the dots', async () => {
		const container = renderHeader('Distributed', ["'default'", "'db'", "'table'"]);

		expect(container).toHaveTextContent('Distributed(…)');
		expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

		fireEvent.mouseOver(screen.getByText('…'));

		expect((await screen.findByRole('tooltip')).textContent).toBe("'default'\n'db'\n'table'");
	});

	it('shows only the label when no arguments are hidden', () => {
		const container = renderHeader("Dictionary('db.name')", []);

		expect(container).toHaveTextContent("Dictionary('db.name')");
		expect(screen.queryByText('…')).not.toBeInTheDocument();
	});
});
