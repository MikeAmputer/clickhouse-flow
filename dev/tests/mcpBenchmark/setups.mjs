/** The ways to reach ClickHouse that are compared. They differ only in the tools and in one sentence of the prompt. */
export const clickhouseUrl = 'http://localhost:45123';
export const admin = { user: 'developer', password: 'developer' };

const chFlow = { type: 'http', url: 'http://localhost:45300/mcp' };
const python = { type: 'http', url: 'http://localhost:45800/mcp' };

export const setups = {
	'ch-flow': {
		description: 'The MCP server of ch-flow: schema and lineage, no rows',
		users: ['benchmark_chflow'],
		health: [chFlow.url],
		mcpServers: { 'ch-flow': chFlow },
		builtInTools: '',
		allowedTools: 'mcp__ch-flow',
		access: 'Use the tools of the MCP server ch-flow to look at the ClickHouse server.',
	},
	python: {
		description: 'The official Python MCP server of ClickHouse: lists of tables and SQL',
		users: ['benchmark_python'],
		health: [python.url],
		mcpServers: { clickhouse: python },
		builtInTools: '',
		allowedTools: 'mcp__clickhouse',
		access: 'Use the tools of the MCP server clickhouse to look at the ClickHouse server.',
	},
	both: {
		description: 'Both MCP servers, in any combination',
		users: ['benchmark_chflow', 'benchmark_python'],
		health: [chFlow.url, python.url],
		mcpServers: { 'ch-flow': chFlow, clickhouse: python },
		builtInTools: '',
		allowedTools: 'mcp__ch-flow,mcp__clickhouse',
		access:
			'Use the tools of the MCP servers ch-flow and clickhouse to look at the ClickHouse server, in any combination that you like.',
	},
	sql: {
		description: '`curl` to the HTTP interface of ClickHouse',
		users: ['benchmark_sql'],
		health: [`${clickhouseUrl}/ping`],
		mcpServers: {},
		builtInTools: 'Bash',
		allowedTools: 'Bash(curl *)',
		access: `Run SQL on the ClickHouse server with curl, and use Bash for nothing else: curl -sS '${clickhouseUrl}/?user=benchmark_sql&password=benchmark' --data-binary 'SELECT 1'`,
	},
};
