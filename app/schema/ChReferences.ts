/**
 * References between ClickHouse objects that TO, FROM and JOIN clauses do not express:
 *
 *   ENGINE = Distributed('cluster', 'database', 'table'[, sharding_key[, 'policy']])
 *   ENGINE = Dictionary('database.dictionary')
 *   ENGINE = Buffer('database', 'table', num_layers, ...), where an empty table means that the rows are dropped
 *   SOURCE(CLICKHOUSE(DB 'database' TABLE 'table' ...))
 *   SOURCE(CLICKHOUSE(QUERY 'SELECT ...' ...))
 *   dictGet*('database.dictionary', ...), dictHas(...), dictIsIn(...)
 */
import { ChTable } from '@/app/db/tables';
import { blankQuoted, unquote as unquoteToken } from './ChQuoting';

export type SourceQuery = {
	query: string;
	database: string;
};

export type SourceParameter = {
	name: string;
	value: string;
	text: string;
};

const distributedRegex = /^Distributed\s*\(\s*'(?:[^'\\]|\\.)*'\s*,\s*'((?:[^'\\]|\\.)*)'\s*,\s*'((?:[^'\\]|\\.)*)'/;
const distributedClusterRegex = /^Distributed\s*\(\s*'((?:[^'\\]|\\.)*)'/;
const bufferRegex = /^Buffer\s*\(\s*'((?:[^'\\]|\\.)*)'\s*,\s*'((?:[^'\\]|\\.)+)'/;
const loopbackHostRegex = /^(?:localhost|127(?:\.\d+){3}|::1)$/i;
const dictionaryEngineRegex = /^Dictionary\s*\(\s*'((?:[^'\\]|\\.)*)'\s*\)/;
const clickHouseSourceRegex = /\bSOURCE\s*\(\s*CLICKHOUSE\s*\(/i;
const sourceParameterRegex = /\s*([a-z_]+)\s+('(?:[^'\\]|\\.|'')*'|[\w.]+)/iy;
const lookupOrQuotedTokenRegex =
	/\bdict(?:Get\w*|Has|IsIn)\s*\(\s*'((?:[^'\\]|\\.)*)'|'(?:[^'\\]|\\.|'')*'|`(?:[^`\\]|\\.|``)*`/g;

export function findDistributedLocalTable(table: ChTable): string | null {
	const match = table.engineFull.match(distributedRegex);

	if (!match) {
		return null;
	}

	return `${unescape(match[1]) || table.database}.${unescape(match[2])}`;
}

export function findDistributedCluster(table: ChTable): string | null {
	const match = table.engineFull.match(distributedClusterRegex);

	return match ? unescape(match[1]) : null;
}

export function findBufferTarget(table: ChTable): string | null {
	const match = table.engineFull.match(bufferRegex);

	return match ? `${unescape(match[1]) || table.database}.${unescape(match[2])}` : null;
}

export function loadsFromAnotherServer(table: ChTable): boolean {
	const host: string | undefined = parseClickHouseSource(table)?.get('HOST');

	return host !== undefined && !loopbackHostRegex.test(host);
}

export function findDictionarySource(table: ChTable): string | null {
	const dictionary = table.engineFull.match(dictionaryEngineRegex);

	if (dictionary) {
		return qualify(unescape(dictionary[1]), table.database);
	}

	return findClickHouseSourceTable(table);
}

export function findDictionaryLookups(table: ChTable): string[] {
	return [...table.createCommand.matchAll(lookupOrQuotedTokenRegex)]
		.filter((match) => match[1] !== undefined)
		.map((match) => qualify(unescape(match[1]), table.database));
}

export function findDictionarySourceQuery(table: ChTable): SourceQuery | null {
	const parameters = parseClickHouseSource(table);
	const query: string | undefined = parameters?.get('QUERY');

	return query ? { query, database: parameters?.get('DB') || table.database } : null;
}

export function listClickHouseSourceParameters(table: ChTable): SourceParameter[] | null {
	const source = blankQuoted(table.createCommand).match(clickHouseSourceRegex);

	if (!source) {
		return null;
	}

	const parameters: SourceParameter[] = [];
	sourceParameterRegex.lastIndex = (source.index as number) + source[0].length;

	let parameter: RegExpExecArray | null = sourceParameterRegex.exec(table.createCommand);

	while (parameter) {
		const name: string = parameter[1].toUpperCase();
		const value: string = parameter[2];

		parameters.push({ name, value: value.startsWith("'") ? unquoteToken(value) : value, text: `${name} ${value}` });
		parameter = sourceParameterRegex.exec(table.createCommand);
	}

	return parameters;
}

function findClickHouseSourceTable(table: ChTable): string | null {
	const parameters = parseClickHouseSource(table);
	const name: string | undefined = parameters?.get('TABLE');

	return name ? `${parameters?.get('DB') || table.database}.${name}` : null;
}

function parseClickHouseSource(table: ChTable): Map<string, string> | null {
	const parameters: SourceParameter[] | null = listClickHouseSourceParameters(table);

	return parameters && new Map(parameters.map(({ name, value }): [string, string] => [name, value]));
}

function qualify(name: string, database: string): string {
	return name.includes('.') ? name : `${database}.${name}`;
}

function unescape(value: string): string {
	return value.replace(/\\(.)/g, '$1');
}
