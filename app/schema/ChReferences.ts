/**
 * References between ClickHouse objects that TO, FROM and JOIN clauses do not express:
 *
 *   ENGINE = Distributed('cluster', 'database', 'table'[, sharding_key[, 'policy']])
 *   ENGINE = Dictionary('database.dictionary')
 *   ENGINE = Buffer('database', 'table', num_layers, ...), where an empty table means that the rows are dropped
 *   SOURCE(CLICKHOUSE(DB 'database' TABLE 'table' ...))
 *   SOURCE(CLICKHOUSE(QUERY 'SELECT ...' ...))
 *   dictGet*('database.dictionary', ...), dictHas(...), dictIsIn(...)
 *   joinGet*('database.table', ...), where the name may also be an identifier
 *
 * ClickHouse adds the database to most names in the definitions that it stores, but keeps the name given to joinGet and
 * the names in a source as written. Without a database, a TABLE of a source is in the database of the dictionary, while
 * a name in its QUERY is in the default database of the server, whatever DB says.
 *
 * A bare name given to joinGet is in the database of the session that runs the query. In materialized views and column
 * defaults, ClickHouse 26.3 and newer reads the default database instead, so that one is tried first for them.
 */
import { ChTable } from '@/app/db/tables';
import { blankQuoted, unquote as unquoteToken } from './ChQuoting';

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
	/\bdict(?:Get\w*|Has|IsIn)\s*\(\s*'((?:[^'\\]|\\.)*)'|\bjoinGet\w*\s*\(\s*(?:'((?:[^'\\]|\\.)*)'|(`(?:[^`\\]|\\.)*`|\w+)(?:\s*\.\s*(`(?:[^`\\]|\\.)*`|\w+))?\s*,)|'(?:[^'\\]|\\.|'')*'|`(?:[^`\\]|\\.|``)*`/g;
export const serverDefaultDatabase = 'default';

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

export function findJoinGetDatabases({ engine, database }: ChTable): [string, ...string[]] {
	return engine === 'View' || database === serverDefaultDatabase ? [database] : [serverDefaultDatabase, database];
}

export function findLookups(table: ChTable): [string, ...string[]][] {
	const [first, ...others] = findJoinGetDatabases(table);
	const inJoinGetDatabases = (name: string): [string, ...string[]] => [
		`${first}.${name}`,
		...others.map((database) => `${database}.${name}`),
	];

	return [...table.createCommand.matchAll(lookupOrQuotedTokenRegex)].flatMap((match): [string, ...string[]][] => {
		const [, dictionary, joinString, identifier, qualified] = match;

		if (dictionary !== undefined) {
			return [[qualify(unescape(dictionary), table.database)]];
		}

		if (joinString !== undefined) {
			const name: string = unescape(joinString);

			return [name.includes('.') ? [name] : inJoinGetDatabases(name)];
		}

		if (identifier === undefined) {
			return [];
		}

		return [
			qualified === undefined
				? inJoinGetDatabases(unquoteName(identifier))
				: [`${unquoteName(identifier)}.${unquoteName(qualified)}`],
		];
	});
}

export function findDictionarySourceQuery(table: ChTable): string | null {
	return parseClickHouseSource(table)?.get('QUERY') || null;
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

function unquoteName(name: string): string {
	return name.startsWith('`') ? unquoteToken(name) : name;
}

function unescape(value: string): string {
	return value.replace(/\\(.)/g, '$1');
}
