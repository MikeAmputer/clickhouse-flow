/**
 * References between ClickHouse objects that TO, FROM and JOIN clauses do not express:
 *
 *   ENGINE = Distributed('cluster', 'database', 'table'[, sharding_key[, 'policy']])
 *   ENGINE = Dictionary('database.dictionary')
 *   SOURCE(CLICKHOUSE(DB 'database' TABLE 'table' ...))
 *   dictGet*('database.dictionary', ...), dictHas(...), dictIsIn(...)
 */
import { ChTable } from '@/app/db/tables';

const distributedRegex = /^Distributed\s*\(\s*'(?:[^'\\]|\\.)*'\s*,\s*'((?:[^'\\]|\\.)*)'\s*,\s*'((?:[^'\\]|\\.)*)'/;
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

function findClickHouseSourceTable(table: ChTable): string | null {
	const source = table.createCommand.match(clickHouseSourceRegex);

	if (!source) {
		return null;
	}

	const parameters: Map<string, string> = new Map();
	sourceParameterRegex.lastIndex = (source.index as number) + source[0].length;

	let parameter: RegExpExecArray | null = sourceParameterRegex.exec(table.createCommand);

	while (parameter) {
		parameters.set(parameter[1].toUpperCase(), unquote(parameter[2]));
		parameter = sourceParameterRegex.exec(table.createCommand);
	}

	const name: string | undefined = parameters.get('TABLE');

	return name ? `${parameters.get('DB') || table.database}.${name}` : null;
}

function qualify(name: string, database: string): string {
	return name.includes('.') ? name : `${database}.${name}`;
}

function unquote(value: string): string {
	return value.startsWith("'") ? unescape(value.slice(1, -1)) : value;
}

function unescape(value: string): string {
	return value.replace(/\\(.)/g, '$1');
}
