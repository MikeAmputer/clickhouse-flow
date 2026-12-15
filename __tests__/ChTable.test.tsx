import { render, screen, within, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import ChTable from '@/app/components/ChTable';

describe('ChTable engine details', () => {
	it('lists the engine arguments after the keys', () => {
		render(
			<ChTable
				fullName="db.events"
				presentationName="events"
				engine="ReplacingMergeTree"
				engineArguments={[]}
				engineRowArguments={['updated_at']}
				hasOwnData={true}
				hasStats={true}
				columns={[]}
				partitionKey="toYYYYMM(date)"
				sortingKey="id"
				primaryKey="id"
				samplingKey=""
				refreshable={null}
				asSelect={null}
				createCommand=""
				materializedViewsConfig={{ renderMode: 'AS_SELECT' }}
			/>,
		);

		fireEvent.click(screen.getAllByRole('button', { name: 'expand-table' }).at(-1) as HTMLElement);

		const rows = within(screen.getByRole('table', { name: 'engine-info' })).getAllByRole('row');

		expect(rows.map((row) => row.textContent)).toEqual([
			'ORDER BYid',
			'PARTITION BYtoYYYYMM(date)',
			'PRIMARY KEYid',
			'ENGINE ARGUMENTSupdated_at',
		]);
	});
});
