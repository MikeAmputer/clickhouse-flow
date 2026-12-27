/**
 * Copies of TimeSeries tables. ClickHouse keeps the rows of such a table in inner tables, which it creates with it. So
 * the copy has the engine of the original, with the engine of every inner table changed for the sandbox:
 *
 *   TimeSeries SETTINGS version = 11 TAGS INNER COLUMNS (...) TAGS INNER ENGINE = ReplicatedReplacingMergeTree ...
 *   TimeSeries SETTINGS version = 11, ... TAGS INNER COLUMNS (...) TAGS INNER ENGINE = ReplacingMergeTree ...
 *
 * The TTL of an inner table stays, because ClickHouse adds it again when it is missing.
 *
 * ClickHouse remembers which tags and metric families it wrote, and does not write them again. In the sandbox a person
 * can delete them, so the copy has no such caches. Their settings exist since version 7 of the table, so older tables
 * are not copied. Tables of version 9 and older can write into tables that a person created: these are not copied either,
 * because the copy would write into the real ones.
 */
import type { ChTable } from '@/app/db/tables';
import type { ObjectDefinition } from '@/app/schema/definition';
import { replaceRange, type Edit } from '@/app/schema/edits';
import type { CreateStatement, Expression, SourceRange, TimeSeriesTarget } from '@/app/schema/parser';
import { composeLocalEngine, joinParts, renameTables, type LocalEngine, type RenameOptions } from './rewrite';

const minimumVersion = 7;

const cacheSettings: Readonly<Record<string, string>> = {
	tags_deduplication_cache_size_bytes: '0',
	metric_families_deduplication_cache_size_bytes: '0',
};

export function canCopyTimeSeries({ storage, statement, unreadable }: ObjectDefinition): boolean {
	const version: Expression | null | undefined = storage?.settings?.settings.find(
		({ name }) => name === 'version',
	)?.value;

	return (
		storage?.engine?.name === 'TimeSeries' &&
		unreadable.length === 0 &&
		version?.kind === 'literal' &&
		Number(version.text) >= minimumVersion &&
		(statement?.timeSeriesTargets ?? []).every(({ table }) => table === null)
	);
}

export function hasInnerProjections({ statement }: ObjectDefinition): boolean {
	return (statement?.timeSeriesTargets ?? []).some(({ columns }) =>
		columns?.items.some(({ kind }) => kind === 'projection'),
	);
}

export function composeTimeSeriesEngine(
	table: Pick<ChTable, 'engine' | 'createCommand'>,
	{ storage, statement, names }: ObjectDefinition,
	options: RenameOptions,
	innerSettings: Readonly<Record<string, string>>,
): LocalEngine {
	const { createCommand } = table;
	const { timeSeriesTargets }: CreateStatement = statement as CreateStatement;
	const engine: LocalEngine = composeLocalEngine(table, { storage, names }, options, cacheSettings);
	const inner: LocalEngine[] = [];
	const edits: Edit[] = [];

	timeSeriesTargets.forEach((target) => {
		if (target.storage) {
			const local: LocalEngine = composeLocalEngine(
				table,
				{ storage: target.storage, names },
				options,
				innerSettings,
				true,
			);

			inner.push(local);
			edits.push(replaceRange(target.storage, local.sql));
		}
	});

	const isInside = (range: SourceRange, { start, end }: SourceRange): boolean =>
		range.start >= start && range.end <= end;
	const targets: LocalEngine[] = timeSeriesTargets.map((range: TimeSeriesTarget) => ({
		...renameTables(
			{ sql: createCommand, names: names.filter(({ node }) => !edits.some((edit) => isInside(node, edit))), range },
			options,
			edits,
		),
		name: engine.name,
	}));
	const { sql } = joinParts([engine, ...targets], ' ');

	return { ...joinParts([engine, ...targets, ...inner], ' '), sql, name: engine.name };
}
