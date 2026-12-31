import fs from 'fs';
import path from 'path';
import type { ConnectionSettings, TlsSettings } from '@/app/db';
import { warnOnceAnHour } from '@/app/utils/warnings';
import { ENV } from './env';

export interface ConfigFile {
	databaseConfigs: DatabaseConfigEntry[];
	exportConfig: ExportConfig;
	canvasConfig: CanvasConfig;
	stylingConfig: StylingConfig;
	columnLineageConfig: ColumnLineageConfig;
	mcpConfig: McpConfig;
	sandboxConfig: SandboxConfig;
}

export interface DatabaseConfigEntry {
	name: string;
	config: DatabaseConfig;
}

export interface DatabaseConfig {
	connectionSettings: ConnectionSettings;
	targetDatabases: string[];
	presentationDatabase?: string;
}

export interface ExportConfig {
	padding: number;
}

export interface CanvasConfig {
	snapToGrid: boolean;
	gridSize: number;
	backgroundColor: string;
	autoFitView: boolean;
}

export type JoinEdgeStyle = 'COMMON' | 'DASHED';

export type DistributedEdgeStyle = 'COMMON' | 'DASHED' | 'DOTTED';

export type InfluenceEdgeStyle = 'NONE' | 'COMMON' | 'DASHED' | 'DOTTED';

export type EngineArgumentsStyle = 'SHORTEN_LONG' | 'SHORTEN_ALL' | 'FULL' | 'ROWS';

export type MaterializedViewStyle = 'ROWS' | 'AS_SELECT' | 'CREATE_COMMAND';

export interface StylingConfig {
	joinEdgeStyle: JoinEdgeStyle;
	distributedEdgeStyle: DistributedEdgeStyle;
	influenceEdgeStyle: InfluenceEdgeStyle;
	engineArgumentsStyle: EngineArgumentsStyle;
	materializedViewStyle: MaterializedViewStyle;
}

export interface ColumnLineageConfig {
	maxSteps: number;
}

export interface McpConfig {
	enabled: boolean;
	token?: string;
}

export type ClickHouseSettingValues = Record<string, string | number | boolean>;

export interface SandboxConfig {
	enabled: boolean;
	connectionSettings: ConnectionSettings;
	database: string;
	lifetimeMinutes: number;
	requestTimeoutSeconds: number;
	allowRealData: boolean;
	allowComputedNames: boolean;
	allowUnsafeSqlFunctions: boolean;
	allowExecutableFunctions: boolean;
	allowWebAssemblyFunctions: boolean;
	allowFileFunctions: boolean;
	allowAiFunctions: boolean;
	allowSerialIds: boolean;
	maxRows: number;
	replaceLogTables: boolean;
	replaceMemoryTables: boolean;
	clickhouseSettings: ClickHouseSettingValues;
}

const defaultConfig: ConfigFile = {
	databaseConfigs: [],
	exportConfig: {
		padding: 20,
	},
	canvasConfig: {
		snapToGrid: true,
		gridSize: 15,
		backgroundColor: '#e0e0dc',
		autoFitView: true,
	},
	stylingConfig: {
		joinEdgeStyle: 'DASHED',
		distributedEdgeStyle: 'DOTTED',
		influenceEdgeStyle: 'NONE',
		engineArgumentsStyle: 'SHORTEN_LONG',
		materializedViewStyle: 'AS_SELECT',
	},
	columnLineageConfig: {
		maxSteps: 100_000,
	},
	mcpConfig: {
		enabled: false,
	},
	sandboxConfig: {
		enabled: false,
		connectionSettings: { url: '', username: '', password: '' },
		database: '',
		lifetimeMinutes: 120,
		requestTimeoutSeconds: 30,
		allowRealData: true,
		allowComputedNames: false,
		allowUnsafeSqlFunctions: false,
		allowExecutableFunctions: false,
		allowWebAssemblyFunctions: false,
		allowFileFunctions: false,
		allowAiFunctions: false,
		allowSerialIds: false,
		maxRows: 1000,
		replaceLogTables: false,
		replaceMemoryTables: false,
		clickhouseSettings: {},
	},
};

function isObject(value: unknown): boolean {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function loadConfigFile(): ConfigFile | null {
	const configPath: string =
		ENV.NODE_ENV !== 'production' ? path.resolve('./dev/dev-config.json') : ENV.CHF_CONFIG_PATH;

	try {
		if (fs.existsSync(configPath)) {
			const raw = fs.readFileSync(configPath, 'utf-8').trim();
			if (!raw) {
				return null;
			}

			const parsed: unknown = JSON.parse(raw);

			if (!isObject(parsed)) {
				console.error(`Ignoring config file ${configPath}: expected a JSON object.`);
				return null;
			}

			return parsed as ConfigFile;
		}
	} catch (err) {
		console.error(`Error loading config from ${configPath}:`, err);
	}
	return null;
}

function composeTlsSettings(certPath: string | undefined, keyPath: string | undefined): TlsSettings | undefined {
	if (!certPath && !keyPath) {
		return undefined;
	}

	return { certPath: certPath ?? '', keyPath: keyPath ?? '' };
}

function getDefaultDatabaseConfig(): {
	dbConfig: DatabaseConfig;
	configName: string;
} | null {
	const { CHF_DB_URL: url, CHF_DB_USERNAME: username, CHF_DB_PASSWORD: password, CHF_DB_NAME: name } = ENV;

	if (url && username && name) {
		const tls = composeTlsSettings(ENV.CHF_DB_TLS_CERT_PATH, ENV.CHF_DB_TLS_KEY_PATH);

		return {
			dbConfig: {
				connectionSettings: { url, username, password, ...(tls && { tls }) },
				targetDatabases: [name],
				presentationDatabase: name,
			},
			configName: ENV.CHF_DB_CONFIG_NAME ?? name,
		};
	}

	const required = { CHF_DB_URL: url, CHF_DB_USERNAME: username, CHF_DB_NAME: name };
	const missing: string[] = Object.entries(required)
		.filter(([, value]) => !value)
		.map(([key]) => key);

	if (missing.length < Object.keys(required).length) {
		console.error(`Skipping database config from environment variables: missing ${missing.join(', ')}.`);
	}

	return null;
}

function removeBadlyShapedValues(config: ConfigFile): void {
	config.databaseConfigs ??= [];

	if (!Array.isArray(config.databaseConfigs)) {
		console.error('Ignoring databaseConfigs: expected an array.');
		config.databaseConfigs = [];
	}

	config.databaseConfigs = config.databaseConfigs.filter((entry, index) => {
		if (!isObject(entry)) {
			console.error(`Skipping database config at index ${index}: expected an object.`);
			return false;
		}

		return true;
	});

	const sections = [
		'exportConfig',
		'canvasConfig',
		'stylingConfig',
		'columnLineageConfig',
		'mcpConfig',
		'sandboxConfig',
	] as const;

	sections.forEach((section) => {
		if (config[section] != null && !isObject(config[section])) {
			console.error(`Ignoring ${section}: expected an object.`);
			delete (config as Partial<ConfigFile>)[section];
		}
	});
}

function setupDbConfigs(config: ConfigFile): void {
	const defaultDbConfig = getDefaultDatabaseConfig();

	if (defaultDbConfig) {
		const defaultEntry: DatabaseConfigEntry = {
			name: defaultDbConfig.configName,
			config: defaultDbConfig.dbConfig,
		};

		config.databaseConfigs = [
			defaultEntry,
			...config.databaseConfigs.filter((entry) => entry.name !== defaultEntry.name),
		];
	}
}

function removeBlankTlsSettings(connectionSettings: ConnectionSettings | undefined): void {
	const tls: unknown = connectionSettings?.tls;

	if (!connectionSettings || !isObject(tls)) {
		return;
	}

	const { certPath, keyPath } = tls as Partial<TlsSettings>;

	if (!certPath && !keyPath) {
		delete connectionSettings.tls;
	}
}

function findTlsProblems(connectionSettings: ConnectionSettings): string[] {
	const tls: unknown = connectionSettings.tls;

	if (tls == null) {
		return [];
	}

	if (!isObject(tls)) {
		return ['connectionSettings.tls is not an object'];
	}

	const { certPath, keyPath } = tls as Partial<TlsSettings>;
	const problems: string[] = [];

	if (!certPath || typeof certPath !== 'string') {
		problems.push('connectionSettings.tls.certPath is empty');
	}

	if (!keyPath || typeof keyPath !== 'string') {
		problems.push('connectionSettings.tls.keyPath is empty');
	}

	if (connectionSettings.url && !/^https:\/\//i.test(connectionSettings.url)) {
		problems.push('connectionSettings.tls requires an https:// url');
	}

	return problems;
}

function findDbConfigProblems(entry: DatabaseConfigEntry): string[] {
	const connectionSettings: ConnectionSettings | undefined = entry.config?.connectionSettings;
	const targetDatabases: string[] | undefined = entry.config?.targetDatabases;
	const problems: string[] = [];

	if (!entry.name) {
		problems.push('name is empty');
	}

	if (!connectionSettings?.url) {
		problems.push('connectionSettings.url is empty');
	}

	if (connectionSettings?.username === '') {
		problems.push('connectionSettings.username is empty');
	}

	if (connectionSettings) {
		problems.push(...findTlsProblems(connectionSettings));
	}

	if (!Array.isArray(targetDatabases) || targetDatabases.length === 0) {
		problems.push('targetDatabases is empty');
	}

	return problems;
}

function removeInvalidDbConfigs(config: ConfigFile): void {
	const usedNames: Set<string> = new Set();

	config.databaseConfigs = config.databaseConfigs.filter((entry) => {
		const problems = findDbConfigProblems(entry);

		if (usedNames.has(entry.name)) {
			problems.push('name is already used');
		}

		if (problems.length > 0) {
			console.error(`Skipping database config "${entry.name ?? ''}": ${problems.join(', ')}.`);
			return false;
		}

		usedNames.add(entry.name);
		return true;
	});
}

function substituteEnv(config: ConfigFile) {
	config.exportConfig ??= { ...defaultConfig.exportConfig };

	config.exportConfig.padding =
		ENV.CHF_EXPORT_PADDING ?? config.exportConfig.padding ?? defaultConfig.exportConfig.padding;

	config.canvasConfig ??= { ...defaultConfig.canvasConfig };

	config.canvasConfig.snapToGrid =
		ENV.CHF_CANVAS_SNAP_TO_GRID ?? config.canvasConfig.snapToGrid ?? defaultConfig.canvasConfig.snapToGrid;

	config.canvasConfig.gridSize =
		ENV.CHF_CANVAS_GRID_SIZE ?? config.canvasConfig.gridSize ?? defaultConfig.canvasConfig.gridSize;

	config.canvasConfig.backgroundColor =
		ENV.CHF_CANVAS_BACKGROUND_COLOR ??
		config.canvasConfig.backgroundColor ??
		defaultConfig.canvasConfig.backgroundColor;

	config.canvasConfig.autoFitView =
		ENV.CHF_CANVAS_AUTO_FIT_VIEW ?? config.canvasConfig.autoFitView ?? defaultConfig.canvasConfig.autoFitView;

	config.stylingConfig ??= { ...defaultConfig.stylingConfig };

	config.stylingConfig.joinEdgeStyle = replaceRemovedStyle(
		'joinEdgeStyle',
		ENV.CHF_STYLING_JOIN_EDGE_STYLE ?? config.stylingConfig.joinEdgeStyle,
	);

	config.stylingConfig.distributedEdgeStyle = replaceRemovedStyle(
		'distributedEdgeStyle',
		ENV.CHF_STYLING_DISTRIBUTED_EDGE_STYLE ?? config.stylingConfig.distributedEdgeStyle,
	);

	config.stylingConfig.influenceEdgeStyle =
		ENV.CHF_STYLING_INFLUENCE_EDGE_STYLE ??
		config.stylingConfig.influenceEdgeStyle ??
		defaultConfig.stylingConfig.influenceEdgeStyle;

	config.stylingConfig.engineArgumentsStyle =
		ENV.CHF_STYLING_ENGINE_ARGUMENTS_STYLE ??
		config.stylingConfig.engineArgumentsStyle ??
		defaultConfig.stylingConfig.engineArgumentsStyle;

	config.stylingConfig.materializedViewStyle =
		ENV.CHF_STYLING_MATERIALIZED_VIEW_STYLE ??
		config.stylingConfig.materializedViewStyle ??
		defaultConfig.stylingConfig.materializedViewStyle;

	config.columnLineageConfig = { maxSteps: resolveMaxSteps(config.columnLineageConfig?.maxSteps) };

	config.mcpConfig ??= { ...defaultConfig.mcpConfig };

	config.mcpConfig.enabled = ENV.CHF_MCP_ENABLED ?? config.mcpConfig.enabled ?? defaultConfig.mcpConfig.enabled;

	config.mcpConfig.token = ENV.CHF_MCP_TOKEN ?? config.mcpConfig.token;

	config.sandboxConfig = resolveSandboxConfig(config.sandboxConfig ?? {});
}

function replaceRemovedStyle<Key extends 'joinEdgeStyle' | 'distributedEdgeStyle'>(
	key: Key,
	style: StylingConfig[Key] | 'NONE' | undefined,
): StylingConfig[Key] {
	const defaultStyle: StylingConfig[Key] = defaultConfig.stylingConfig[key];

	if (style === 'NONE') {
		warnOnceAnHour(
			`Ignoring NONE as stylingConfig.${key}: these edges can no longer be hidden, using ${defaultStyle}.`,
		);

		return defaultStyle;
	}

	return style ?? defaultStyle;
}

function resolveMaxSteps(fromFile: unknown): number {
	const maxSteps: unknown = ENV.CHF_COLUMN_LINEAGE_MAX_STEPS ?? fromFile ?? defaultConfig.columnLineageConfig.maxSteps;

	if (typeof maxSteps === 'number' && Number.isInteger(maxSteps) && maxSteps > 0) {
		return maxSteps;
	}

	console.error('Ignoring columnLineageConfig.maxSteps: expected a positive whole number.');

	return defaultConfig.columnLineageConfig.maxSteps;
}

function resolveSandboxConfig(section: Partial<SandboxConfig>): SandboxConfig {
	const defaults: SandboxConfig = defaultConfig.sandboxConfig;
	const fromFile: Partial<ConnectionSettings> = isObject(section.connectionSettings)
		? (section.connectionSettings as ConnectionSettings)
		: {};
	const tls: TlsSettings | undefined =
		composeTlsSettings(ENV.CHF_SANDBOX_DB_TLS_CERT_PATH, ENV.CHF_SANDBOX_DB_TLS_KEY_PATH) ?? fromFile.tls;

	const connectionSettings: ConnectionSettings = {
		url: ENV.CHF_SANDBOX_DB_URL ?? fromFile.url ?? defaults.connectionSettings.url,
		username: ENV.CHF_SANDBOX_DB_USERNAME ?? fromFile.username ?? defaults.connectionSettings.username,
		password: ENV.CHF_SANDBOX_DB_PASSWORD ?? fromFile.password ?? defaults.connectionSettings.password,
		...(tls && { tls }),
	};

	removeBlankTlsSettings(connectionSettings);

	const resolved: SandboxConfig = {
		enabled: ENV.CHF_SANDBOX_ENABLED ?? section.enabled ?? defaults.enabled,
		connectionSettings,
		database: ENV.CHF_SANDBOX_DB_NAME ?? section.database ?? defaults.database,
		lifetimeMinutes: ENV.CHF_SANDBOX_LIFETIME_MINUTES ?? section.lifetimeMinutes ?? defaults.lifetimeMinutes,
		requestTimeoutSeconds:
			ENV.CHF_SANDBOX_REQUEST_TIMEOUT_SECONDS ?? section.requestTimeoutSeconds ?? defaults.requestTimeoutSeconds,
		allowRealData: ENV.CHF_SANDBOX_ALLOW_REAL_DATA ?? section.allowRealData ?? defaults.allowRealData,
		allowComputedNames:
			ENV.CHF_SANDBOX_ALLOW_COMPUTED_NAMES ?? section.allowComputedNames ?? defaults.allowComputedNames,
		allowUnsafeSqlFunctions:
			ENV.CHF_SANDBOX_ALLOW_UNSAFE_SQL_FUNCTIONS ?? section.allowUnsafeSqlFunctions ?? defaults.allowUnsafeSqlFunctions,
		allowExecutableFunctions:
			ENV.CHF_SANDBOX_ALLOW_EXECUTABLE_FUNCTIONS ??
			section.allowExecutableFunctions ??
			defaults.allowExecutableFunctions,
		allowWebAssemblyFunctions:
			ENV.CHF_SANDBOX_ALLOW_WEB_ASSEMBLY_FUNCTIONS ??
			section.allowWebAssemblyFunctions ??
			defaults.allowWebAssemblyFunctions,
		allowFileFunctions:
			ENV.CHF_SANDBOX_ALLOW_FILE_FUNCTIONS ?? section.allowFileFunctions ?? defaults.allowFileFunctions,
		allowAiFunctions: ENV.CHF_SANDBOX_ALLOW_AI_FUNCTIONS ?? section.allowAiFunctions ?? defaults.allowAiFunctions,
		allowSerialIds: ENV.CHF_SANDBOX_ALLOW_SERIAL_IDS ?? section.allowSerialIds ?? defaults.allowSerialIds,
		maxRows: ENV.CHF_SANDBOX_MAX_ROWS ?? section.maxRows ?? defaults.maxRows,
		replaceLogTables: ENV.CHF_SANDBOX_REPLACE_LOG_TABLES ?? section.replaceLogTables ?? defaults.replaceLogTables,
		replaceMemoryTables:
			ENV.CHF_SANDBOX_REPLACE_MEMORY_TABLES ?? section.replaceMemoryTables ?? defaults.replaceMemoryTables,
		clickhouseSettings:
			ENV.CHF_SANDBOX_CLICKHOUSE_SETTINGS ?? section.clickhouseSettings ?? defaults.clickhouseSettings,
	};

	if (resolved.enabled !== true) {
		return { ...resolved, enabled: false };
	}

	const problems: string[] = findSandboxProblems(resolved);

	if (problems.length > 0) {
		console.error(`Sandbox is disabled: ${problems.join(', ')}.`);
	}

	return { ...resolved, enabled: problems.length === 0 };
}

function findSandboxProblems({
	connectionSettings,
	database,
	lifetimeMinutes,
	requestTimeoutSeconds,
	allowRealData,
	allowComputedNames,
	allowUnsafeSqlFunctions,
	allowExecutableFunctions,
	allowWebAssemblyFunctions,
	allowFileFunctions,
	allowAiFunctions,
	allowSerialIds,
	maxRows,
	replaceLogTables,
	replaceMemoryTables,
	clickhouseSettings,
}: SandboxConfig): string[] {
	const problems: string[] = [];

	if (!connectionSettings.url) {
		problems.push('connectionSettings.url is empty');
	}

	if (!connectionSettings.username) {
		problems.push('connectionSettings.username is empty');
	}

	problems.push(...findTlsProblems(connectionSettings));

	if (!database) {
		problems.push('database is empty');
	}

	if (typeof lifetimeMinutes !== 'number' || !(lifetimeMinutes > 0)) {
		problems.push('lifetimeMinutes is not a positive number');
	}

	if (!Number.isInteger(requestTimeoutSeconds) || requestTimeoutSeconds < 1) {
		problems.push('requestTimeoutSeconds is not a positive whole number');
	}

	if (!Number.isInteger(maxRows) || maxRows < 1) {
		problems.push('maxRows is not a positive whole number');
	}

	Object.entries({
		allowRealData,
		allowComputedNames,
		allowUnsafeSqlFunctions,
		allowExecutableFunctions,
		allowWebAssemblyFunctions,
		allowFileFunctions,
		allowAiFunctions,
		allowSerialIds,
		replaceLogTables,
		replaceMemoryTables,
	}).forEach(([name, value]) => {
		if (typeof value !== 'boolean') {
			problems.push(`${name} is not true or false`);
		}
	});

	if (
		!isObject(clickhouseSettings) ||
		!Object.values(clickhouseSettings).every((value) => ['string', 'number', 'boolean'].includes(typeof value))
	) {
		problems.push('clickhouseSettings is not an object with a value for every setting');
	}

	return problems;
}

let cachedConfig: ConfigFile | null = null;

export function getConfig(): ConfigFile {
	if (cachedConfig) {
		return cachedConfig;
	}

	const config = loadConfigFile() ?? structuredClone(defaultConfig);

	removeBadlyShapedValues(config);
	setupDbConfigs(config);
	config.databaseConfigs.forEach((entry) => removeBlankTlsSettings(entry.config?.connectionSettings));
	removeInvalidDbConfigs(config);
	substituteEnv(config);

	if (ENV.CHF_CACHE_CONFIG) {
		cachedConfig = config;
	}

	return config;
}

export function getDatabaseConfigs(): Map<string, DatabaseConfig> {
	const result = getConfig().databaseConfigs.reduce(
		(map, entry) => map.set(entry.name, entry.config),
		new Map<string, DatabaseConfig>(),
	);

	return result;
}
