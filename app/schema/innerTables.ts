/**
 * Inner tables. ClickHouse creates them to keep the rows of another object, their owner:
 *
 *   owner                          name of the inner table      in a database without UUIDs (Ordinary)
 *   materialized view without TO   .inner_id.<uuid>             .inner.<view>
 *   TimeSeries table               .inner_id.<kind>.<uuid>      .inner.<kind>.<table>
 *
 * The UUID is the one of the owner, and the owner is always in the same database. The kinds of a TimeSeries table, such
 * as samples or tags, depend on the version of ClickHouse, so there is no list of them. Anyone can create a table with
 * such a name: without a matching owner it is a normal table.
 *
 * While a view refreshes, it writes into .tmp.inner_id.<uuid>, which then replaces the inner table.
 *
 * The rules follow src/Storages/tryGetOwnerTable.cpp of ClickHouse (Copyright 2016-2026 ClickHouse, Inc., Apache
 * License 2.0).
 */
import type { ChTable } from '@/app/db/tables';
import type { ObjectDefinition } from './definition';

type PossibleOwner = {
	table: Pick<ChTable, 'name' | 'uuid' | 'engine'>;
	definition: Pick<ObjectDefinition, 'viewTarget'>;
};

const temporaryNameRegex = /^\.tmp\.inner(?:_id)?\./;
const kindRegex = /^(\.inner(?:_id)?\.)([^.]+)\./;
const uuidNameRegex = /(\.inner_id\.(?:\w+\.)?)([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/g;

export function isTemporaryInnerTable(name: string): boolean {
	return temporaryNameRegex.test(name);
}

export function ownsInnerTables({ table: { engine }, definition }: PossibleOwner): boolean {
	return engine === 'TimeSeries' || (engine === 'MaterializedView' && definition.viewTarget === null);
}

export function listInnerTablePatterns(owner: PossibleOwner): string[] {
	const { name, uuid, engine } = owner.table;
	const kind: string = engine === 'TimeSeries' ? '*.' : '';

	return ownsInnerTables(owner) ? [`.inner_id.${kind}${uuid}`, `.inner.${kind}${name}`] : [];
}

export function listPossiblePatterns(name: string): string[] {
	return [name, name.replace(kindRegex, '$1*.')];
}

export function fillInnerTablePattern(pattern: string, name: string): string {
	return pattern.replace('*', () => name.match(kindRegex)?.[2] ?? '*');
}

export function nameInnerTablesByOwner(text: string, ownerNames: ReadonlyMap<string, string>): string {
	return text.replace(uuidNameRegex, (name: string, prefix: string, uuid: string) => {
		const owner: string | undefined = ownerNames.get(uuid);

		return owner === undefined ? name : `${prefix}${owner}`;
	});
}
