/**
 * Warns in the log about queries whose column lineage was not finished, because they need more steps than
 * `columnLineageConfig.maxSteps` allows. See columnLineage/expressions.ts for what a step is.
 *
 * MCP writes to the log of the server, the canvas to the console of the browser.
 */
import { warnOnceAnHour } from '@/app/utils/warnings';
import type { ColumnLineage } from './columnEdges';

export function warnAboutStepLimit(connection: string, { gaps }: Pick<ColumnLineage, 'gaps'>): void {
	gaps
		.filter(({ kind }) => kind === 'too-complex')
		.forEach(({ table, name }) =>
			warnOnceAnHour(
				`Column lineage of "${table}" in "${connection}" is incomplete: it needs more than ${name} steps. To allow more, raise columnLineageConfig.maxSteps or CHF_COLUMN_LINEAGE_MAX_STEPS.`,
			),
		);
}
