/**
 * The condition that leaves out the tables of sandboxes. A TimeSeries table of a sandbox has inner tables, whose names
 * have no sandbox prefix: they end with the UUID of that table, or with its name in an Ordinary database.
 */
export function composeSandboxFilter(column: 'name' | 'table'): string {
	const owner = `arrayElement(splitByChar('.', ${column}), -1)`;

	return `not startsWith(${column}, {sandboxPrefix: String})
    and not (
        startsWith(${column}, '.inner')
        and (
            startsWith(${owner}, {sandboxPrefix: String})
            or ${owner} in (
                select toString(uuid)
                from system.tables
                where database in {databases: Array(String)} and startsWith(name, {sandboxPrefix: String})
            )
        )
    )`;
}
