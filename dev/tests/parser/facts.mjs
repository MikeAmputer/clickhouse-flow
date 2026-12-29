/**
 * Brings the tree of the server and our tree to the same lists of facts, so that they can be compared:
 *
 *   CREATE TABLE shop.orders (id UInt64, day Date DEFAULT today()) ENGINE = MergeTree ORDER BY id
 *
 *   kind       table                      engine     MergeTree
 *   name       shop.orders                storage    ORDER BY
 *   columns    id UInt64,                 names      id
 *              day Date DEFAULT           functions  today
 *
 * The same syntax may have two forms in the two trees. `simplifyServerNode` and `simplifyOurNode` bring them together
 * before the facts are read. Only a difference in form belongs there, never a mistake of our parser.
 */
const ignoredFunctions = new Set([
	...['array', 'tuple', 'negate', 'cast', 'accuratecastornull', 'trycast'],
	...['fill', 'viewexplain', 'sqlstandardvalues', 'globalvariable'],
]);
const sameFunctions = {
	between: ['and', 'greaterorequals', 'lessorequals'],
	notbetween: ['or', 'less', 'greater'],
	casewithexpression: ['case'],
	multiif: ['case'],
	ltrim: ['trim'],
	rtrim: ['trim'],
	trimleft: ['trim'],
	trimright: ['trim'],
	trimboth: ['trim'],
	isunknownpredicate: ['isnull'],
	isnotunknownpredicate: ['isnotnull'],
	istruepredicate: ['isnotdistinctfrom'],
	isfalsepredicate: ['isnotdistinctfrom'],
	isnottruepredicate: ['isdistinctfrom'],
	isnotfalsepredicate: ['isdistinctfrom'],
};
const madeUpNameRegex = /^_a\d*$/;
const queryClauses = {
	prewhere: 'PREWHERE',
	where: 'WHERE',
	group_by: 'GROUP BY',
	group_by_all: 'GROUP BY',
	having: 'HAVING',
	qualify: 'QUALIFY',
	order_by: 'ORDER BY',
	limit_by: 'LIMIT BY',
	settings: 'SETTINGS',
};
const storageClauses = {
	partition_by: 'PARTITION BY',
	primary_key: 'PRIMARY KEY',
	order_by: 'ORDER BY',
	unique_key: 'UNIQUE KEY',
	sample_by: 'SAMPLE BY',
	ttl_table: 'TTL',
};
const aggregateTypes = new Set(['AggregateFunction', 'SimpleAggregateFunction']);
const comparedClauses = new Set(Object.values(queryClauses));

const nameOf = (...parts) =>
	parts
		.filter(Boolean)
		.join('.')
		.replaceAll(/\{[^}]*\}/g, '')
		.replaceAll(/\.:`Array\([^`]*\)`/g, '')
		.replaceAll(/^\.|\.$/g, '');
const withAlias = (name, alias) => (alias ? `${name} AS ${alias}` : name);
const unique = (values) => [...new Set(values)].sort();

const readFunctionName = (name) => {
	const lower = name
		.toLowerCase()
		.replaceAll('_', '')
		.replace(/distinct(if)?$/, '$1');

	return sameFunctions[lower] ?? [lower.startsWith('tointerval') ? 'interval' : lower];
};

const walk = (value, simplify, visit) => {
	if (value === null || typeof value !== 'object') {
		return;
	}

	const node = Array.isArray(value) ? value : simplify(value);

	if (!Array.isArray(node)) {
		visit(node);
	}

	Object.values(node).forEach((child) => walk(child, simplify, visit));
};

const collect = (root, simplify, readers) => {
	const found = Object.fromEntries(Object.keys(readers).map((fact) => [fact, []]));

	walk(root, simplify, (node) =>
		Object.entries(readers).forEach(([fact, read]) => {
			found[fact].push(...(read(node) || []));
		}),
	);

	return {
		tables: found.tables.sort(),
		commonTables: found.commonTables.sort(),
		clauses: found.clauses.sort(),
		names: unique(found.names.map((name) => nameOf(name))).filter((name) => name && !madeUpNameRegex.test(name)),
		aliases: unique(found.aliases.map((alias) => nameOf(alias))).filter((alias) => alias && !alias.startsWith('@@')),
		functions: unique(found.functions.flatMap(readFunctionName)).filter((name) => !ignoredFunctions.has(name)),
	};
};

const simplifyServerNode = ({ order_by_all: isOrderByAll, ...node }) => {
	switch (node.type) {
		case 'CreateQuery':
			return { ...node, database_ast: null, table_ast: null, dictionary: null, sql_security: null };
		case 'CreateSQLFunctionQuery':
			return node.function_core;
		case 'ColumnDeclaration':
			return {
				...node,
				data_type: null,
				statistics_desc: null,
				codec: null,
				collation: null,
				default_expression: node.ephemeral_default ? null : node.default_expression,
			};
		case 'CodecDeclaration':
			return {};
		case 'DictionaryAttributeDeclaration':
			return { ...node, attr_type: null };
		case 'SelectQuery':
			return isOrderByAll ? { ...node, order_by: { type: 'All' } } : node;
		case 'ColumnsApplyTransformer':
			return node.func_name ? { ...node, type: 'Function', name: node.func_name } : node;
		case 'ColumnsReplaceTransformerReplacement':
			return { ...node, alias: node.name };
		case 'Function':
			return node.name === 'CODEC' ? {} : node;
		default:
			return node;
	}
};

const readServerName = ({ name, name_parts: parts }) => nameOf(name || parts?.join('.'));

const readServerTypeNames = (type) => {
	const names = [];

	walk(
		type,
		(node) => node,
		(node) => {
			if (node.type?.endsWith('DataType')) {
				names.push(node.name);
			}

			if (aggregateTypes.has(node.name)) {
				const [state] = node.arguments?.children ?? [];

				names.push(state?.name ?? '');
			}
		},
	);

	return names;
};

const readServerKind = (tree) => {
	if (tree.type !== 'CreateQuery') {
		return tree.type === 'CreateSQLFunctionQuery' ? 'function' : 'query';
	}

	if (tree.is_dictionary) {
		return 'dictionary';
	}

	return tree.is_materialized_view ? 'materialized-view' : tree.is_ordinary_view ? 'view' : 'table';
};

const readServerSettings = (set) => [...(set?.changes ?? []).map(({ name }) => name), ...(set?.default_settings ?? [])];

const describeServerObject = (tree) => {
	const { dictionary, refresh_strategy: refresh } = tree;
	const targets = tree.targets?.targets ?? [];
	const target = targets.find(({ kind, table_name: name }) => kind === 'To' && name);
	const storage = tree.storage ?? targets.find(({ kind }) => kind === 'To')?.inner_engine;
	const columns = tree.columns_list?.columns?.children ?? tree.dictionary_attributes_list?.children ?? [];

	return {
		name: [nameOf(tree.database, tree.table)],
		target: target ? [nameOf(target.table_database, target.table_name)] : [],
		source: tree.as_table ? [nameOf(tree.as_database, tree.as_table)] : [],
		columns: columns.map((column) =>
			[
				column.name,
				...readServerTypeNames(column.data_type ?? column.attr_type),
				column.default_specifier ?? (column.default_value && 'DEFAULT'),
			]
				.filter(Boolean)
				.join(' '),
		),
		engine: storage?.engine ? [storage.engine.name] : [],
		storage: Object.keys(storageClauses)
			.filter((key) => storage?.[key])
			.map((key) => storageClauses[key])
			.sort(),
		settings: [storage?.settings, tree.settings_ast].flatMap(readServerSettings).sort(),
		dictionary: dictionary
			? [
					`key ${(dictionary.primary_key?.children ?? []).map(({ name }) => name).join(' ')}`,
					`source ${dictionary.source?.name ?? ''}`,
					`layout ${dictionary.layout?.layout_type ?? ''}`,
				]
			: [],
		refresh: refresh ? [refresh.schedule_kind] : [],
	};
};

export const describeServerTree = (tree) => ({
	kind: [readServerKind(tree)],
	...(tree.type === 'CreateQuery' && describeServerObject(tree)),
	...collect(tree, simplifyServerNode, {
		tables: ({ type, database_and_table_name: table }) =>
			type === 'TableExpression' && table && [withAlias(readServerName(table), table.alias)],
		commonTables: ({ type, name }) => type === 'WithElement' && [name],
		clauses: (node) =>
			['SelectQuery', 'ProjectionSelectQuery'].includes(node.type) &&
			Object.keys(queryClauses)
				.filter((key) => node[key])
				.map((key) => queryClauses[key]),
		names: (node) => node.type === 'Identifier' && [readServerName(node)],
		aliases: ({ alias }) => alias && [alias],
		functions: ({ type, name }) => type === 'Function' && [name],
	}),
});

const isObject = (value) => 'security' in value;
const isAll = (expressions) =>
	expressions.length === 1 &&
	expressions[0].kind === 'identifier' &&
	expressions[0].parts.length === 1 &&
	!expressions[0].parts[0].isQuoted &&
	expressions[0].parts[0].text.toUpperCase() === 'ALL';
const readTable = ({ database, table }) => nameOf(database?.text, table.text);

export const isReadByOurParser = ({ type, table }) =>
	type === 'CreateQuery' ? Boolean(table) : type !== 'CreateWasmFunctionQuery';

const simplifyOurNode = (node) => {
	if (isObject(node)) {
		return { ...node, dictionary: null };
	}

	if (node.kind === 'column' || node.kind === 'cast') {
		return { ...node, type: null };
	}

	if (node.settings) {
		return { ...node, settings: [] };
	}

	if (node.streamExpressions) {
		return { ...node, streamExpressions: node.streamExpressions.filter(({ name }) => name !== 'interval') };
	}

	if (node.kind === 'index' && !node.name) {
		return {};
	}

	if (['STATISTICS', 'CODEC'].includes(node.keyword) || (node.keyword === 'ORDER BY' && isAll(node.expressions))) {
		return { ...node, expressions: [] };
	}

	if (node.kind === 'function' && node.name.toUpperCase() === 'CODEC') {
		return {};
	}

	if (node.kind === 'function' && node.filter) {
		return { ...node, name: `${node.name}if` };
	}

	if (node.kind === 'APPLY' && node.expressions[0]?.kind === 'identifier') {
		return { kind: 'function', name: node.expressions[0].parts[0].text };
	}

	return node;
};

const readStateName = ({ name, parts }) => name ?? parts?.map(({ text }) => text).join('.') ?? '';

const readOurTypeNames = (type) =>
	type
		? [
				type.name,
				...(type.arguments ?? []).flatMap((argument, index) => {
					if (argument.kind === 'type') {
						return readOurTypeNames(argument.type);
					}

					return aggregateTypes.has(type.name) && index === 0 ? [readStateName(argument.value)] : [];
				}),
			]
		: [];

const isPrimaryKey = (modifiers) => modifiers?.some(({ keyword }) => keyword === 'PRIMARY KEY');

const listKeysInColumns = (columns) =>
	(columns?.items ?? []).some(({ kind, modifiers }) => kind === 'primary-key' || isPrimaryKey(modifiers))
		? [{ keyword: 'PRIMARY KEY' }]
		: [];

const describeOurObject = ({ name, target, asTable, columns, storage, dictionary, refresh }) => ({
	name: [readTable(name)],
	target: target ? [readTable(target)] : [],
	source: asTable ? [readTable(asTable)] : [],
	columns: (columns?.items ?? [])
		.filter(({ kind }) => kind === 'column')
		.map((column) =>
			[column.name.text, ...readOurTypeNames(column.type), column.default?.kind].filter(Boolean).join(' '),
		),
	engine: storage?.engine ? [storage.engine.name] : [],
	storage: unique([...(storage?.clauses ?? []), ...listKeysInColumns(columns)].map(({ keyword }) => keyword)),
	settings: (storage?.settings?.settings ?? []).map((setting) => setting.name).sort(),
	dictionary: dictionary
		? [
				`key ${(dictionary.primaryKey?.columns ?? []).map(({ text }) => text).join(' ')}`,
				`source ${dictionary.source?.name.toLowerCase() ?? ''}`,
				`layout ${dictionary.layout?.name.toLowerCase() ?? ''}`,
			]
		: [],
	refresh: refresh?.schedule ? [refresh.schedule] : [],
});

export const describeOurTree = (value) => ({
	kind: [isObject(value) || value.kind === 'query' ? value.kind : 'function'],
	...(isObject(value) && describeOurObject(value)),
	...collect(value, simplifyOurNode, {
		tables: ({ source, alias }) => source?.kind === 'table' && [withAlias(readTable(source), alias?.text)],
		commonTables: ({ kind, name }) => kind === 'common-table' && [name.text],
		clauses: ({ kind, clauses }) =>
			kind === 'select' &&
			unique(clauses.map(({ keyword }) => (keyword === 'DISTINCT ON' ? 'LIMIT BY' : keyword))).filter((keyword) =>
				comparedClauses.has(keyword),
			),
		names: ({ kind, name, parts, columnNames, modifiers }) => [
			...(kind === 'identifier' ? [parts.map(({ text }) => text).join('.')] : []),
			...(kind === 'alias' || isPrimaryKey(modifiers) ? [name.text] : []),
			...(columnNames ?? []).map(({ text }) => text),
		],
		aliases: ({ alias }) => alias && [alias.text],
		functions: ({ kind, name }) => kind === 'function' && [name],
	}),
});
