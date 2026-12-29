/**
 * Columns of the tables on the server, in the form that the resolver asks for them.
 */
const computedKinds = ['MATERIALIZED', 'ALIAS', 'EPHEMERAL'];

export const selectColumns = 'SELECT database, table, name, default_kind AS kind FROM system.columns WHERE';

export const parseRows = (text) =>
	text
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line));

export const buildCatalog = (rows) => {
	const tables = new Map();

	rows.forEach(({ database, table, name, kind }) => {
		const key = `${database}.${table}`;
		const columns = tables.get(key) ?? [];

		columns.push({ name, computedKind: computedKinds.includes(kind) ? kind : null });
		tables.set(key, columns);
	});

	return tables;
};
