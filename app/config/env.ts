import { parseEnv } from 'znv';
import { z } from 'zod';

export const joinEdgeStyles = ['COMMON', 'DASHED'] as const;
export const distributedEdgeStyles = ['COMMON', 'DASHED', 'DOTTED'] as const;

export const ENV = parseEnv(process.env, {
	CHF_CONFIG_PATH: z.string().nonempty().optional().default('/app/config/config.json'),
	CHF_CACHE_CONFIG: z.coerce.boolean().optional().default(true),

	CHF_DB_URL: z.string().nonempty().optional(),
	CHF_DB_USERNAME: z.string().nonempty().optional(),
	CHF_DB_PASSWORD: z.string().optional().default(''),
	CHF_DB_NAME: z.string().nonempty().optional(),
	CHF_DB_CONFIG_NAME: z.string().nonempty().optional(),
	CHF_DB_TLS_CERT_PATH: z.string().optional(),
	CHF_DB_TLS_KEY_PATH: z.string().optional(),

	CHF_EXPORT_PADDING: z.coerce.number().int().nonnegative().optional(),

	CHF_CANVAS_SNAP_TO_GRID: z.coerce.boolean().optional(),
	CHF_CANVAS_GRID_SIZE: z.coerce.number().int().positive().optional(),
	CHF_CANVAS_AUTO_FIT_VIEW: z.coerce.boolean().optional(),
	CHF_CANVAS_BACKGROUND_COLOR: z
		.string()
		.nonempty()
		.regex(/^#([0-9a-fA-F]{6})$/, {
			message: 'Invalid hex color format. Expected format: #rrggbb',
		})
		.optional(),

	CHF_STYLING_JOIN_EDGE_STYLE: z.enum(joinEdgeStyles).optional(),
	CHF_STYLING_DISTRIBUTED_EDGE_STYLE: z.enum(distributedEdgeStyles).optional(),
	CHF_STYLING_INFLUENCE_EDGE_STYLE: z.enum(['NONE', 'COMMON', 'DASHED', 'DOTTED']).optional(),
	CHF_STYLING_ENGINE_ARGUMENTS_STYLE: z.enum(['SHORTEN_LONG', 'SHORTEN_ALL', 'FULL', 'ROWS']).optional(),
	CHF_STYLING_MATERIALIZED_VIEW_STYLE: z.enum(['ROWS', 'AS_SELECT', 'CREATE_COMMAND']).optional(),

	CHF_COLUMN_LINEAGE_MAX_STEPS: z.coerce.number().int().positive().optional(),

	CHF_MCP_ENABLED: z.coerce.boolean().optional(),
	CHF_MCP_TOKEN: z.string().optional(),

	CHF_SANDBOX_ENABLED: z.coerce.boolean().optional(),
	CHF_SANDBOX_DB_URL: z.string().nonempty().optional(),
	CHF_SANDBOX_DB_USERNAME: z.string().nonempty().optional(),
	CHF_SANDBOX_DB_PASSWORD: z.string().optional(),
	CHF_SANDBOX_DB_NAME: z.string().nonempty().optional(),
	CHF_SANDBOX_DB_TLS_CERT_PATH: z.string().optional(),
	CHF_SANDBOX_DB_TLS_KEY_PATH: z.string().optional(),
	CHF_SANDBOX_LIFETIME_MINUTES: z.coerce.number().positive().optional(),
	CHF_SANDBOX_REQUEST_TIMEOUT_SECONDS: z.coerce.number().int().positive().optional(),
	CHF_SANDBOX_ALLOW_REAL_DATA: z.coerce.boolean().optional(),
	CHF_SANDBOX_ALLOW_COMPUTED_NAMES: z.coerce.boolean().optional(),
	CHF_SANDBOX_ALLOW_UNSAFE_SQL_FUNCTIONS: z.coerce.boolean().optional(),
	CHF_SANDBOX_ALLOW_EXECUTABLE_FUNCTIONS: z.coerce.boolean().optional(),
	CHF_SANDBOX_ALLOW_WEB_ASSEMBLY_FUNCTIONS: z.coerce.boolean().optional(),
	CHF_SANDBOX_ALLOW_FILE_FUNCTIONS: z.coerce.boolean().optional(),
	CHF_SANDBOX_ALLOW_AI_FUNCTIONS: z.coerce.boolean().optional(),
	CHF_SANDBOX_ALLOW_SERIAL_IDS: z.coerce.boolean().optional(),
	CHF_SANDBOX_MAX_ROWS: z.coerce.number().int().positive().optional(),
	CHF_SANDBOX_REPLACE_LOG_TABLES: z.coerce.boolean().optional(),
	CHF_SANDBOX_REPLACE_MEMORY_TABLES: z.coerce.boolean().optional(),
	CHF_SANDBOX_CLICKHOUSE_SETTINGS: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),

	NODE_ENV: z.enum(['development', 'production', 'test']),
});
