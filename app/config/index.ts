import fs from 'fs';
import path from 'path';
import type { ChConnectionSettings, ChTlsSettings } from '@/app/db';
import { ENV } from './env';

export interface ConfigFile {
	databaseConfigs: DatabaseConfigEntry[];
	exportConfig: ExportConfig;
	canvasConfig: CanvasConfig;
	materializedViewsConfig: MaterializedViewsConfig;
	mcpConfig: McpConfig;
}

export interface DatabaseConfigEntry {
	name: string;
	config: DatabaseConfig;
}

export interface DatabaseConfig {
	connectionSettings: ChConnectionSettings;
	targetDatabases: string[];
	presentationDatabase?: string;
	/**
	 * @deprecated Use `joinEdgeStyle`, which overwrites this value when present.
	 */
	respectJoins: boolean;
	joinEdgeStyle: JoinEdgeStyle;
	distributedEdgeStyle: DistributedEdgeStyle;
	engineArgumentsStyle: EngineArgumentsStyle;
}

export type EngineArgumentsStyle = 'SHORTEN_LONG' | 'SHORTEN_ALL' | 'FULL' | 'ROWS';

export type JoinEdgeStyle = 'NONE' | 'COMMON' | 'DASHED';

export type DistributedEdgeStyle = 'NONE' | 'COMMON' | 'DASHED' | 'DOTTED';

export interface ExportConfig {
	format: 'PDF' | 'SVG';
	padding: number;
}

export interface CanvasConfig {
	snapToGrid: boolean;
	gridSize: number;
	backgroundColor: string;
	autoFitView: boolean;
}

export interface MaterializedViewsConfig {
	renderMode: 'ROWS' | 'AS_SELECT' | 'CREATE_COMMAND';
}

export interface McpConfig {
	enabled: boolean;
	token?: string;
}

const defaultJoinEdgeStyle: JoinEdgeStyle = 'DASHED';
const defaultDistributedEdgeStyle: DistributedEdgeStyle = 'DOTTED';
const defaultEngineArgumentsStyle: EngineArgumentsStyle = 'SHORTEN_LONG';

const defaultConfig: ConfigFile = {
	databaseConfigs: [],
	exportConfig: {
		format: 'PDF',
		padding: 20,
	},
	canvasConfig: {
		snapToGrid: true,
		gridSize: 15,
		backgroundColor: '#e0e0dc',
		autoFitView: true,
	},
	materializedViewsConfig: {
		renderMode: 'AS_SELECT',
	},
	mcpConfig: {
		enabled: false,
	},
};

function isObject(value: unknown): boolean {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function loadConfigFile(): ConfigFile | null {
	const configPath: string =
		ENV.NODE_ENV !== 'production' ? path.resolve('./app/config/dev-config.json') : ENV.CHF_CONFIG_PATH;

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

function getEnvTlsSettings(): ChTlsSettings | undefined {
	const { CHF_DB_TLS_CERT_PATH: certPath, CHF_DB_TLS_KEY_PATH: keyPath } = ENV;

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
		const tls = getEnvTlsSettings();

		return {
			dbConfig: {
				connectionSettings: { url, username, password, ...(tls && { tls }) },
				targetDatabases: [name],
				presentationDatabase: name,
				respectJoins: true,
				joinEdgeStyle: ENV.CHF_DB_JOIN_EDGE_STYLE ?? defaultJoinEdgeStyle,
				distributedEdgeStyle: ENV.CHF_DB_DISTRIBUTED_EDGE_STYLE ?? defaultDistributedEdgeStyle,
				engineArgumentsStyle: ENV.CHF_DB_ENGINE_ARGUMENTS_STYLE ?? defaultEngineArgumentsStyle,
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

	const sections = ['exportConfig', 'canvasConfig', 'materializedViewsConfig', 'mcpConfig'] as const;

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

function removeBlankTlsSettings(config: ConfigFile): void {
	config.databaseConfigs.forEach((entry) => {
		const connectionSettings: ChConnectionSettings | undefined = entry.config?.connectionSettings;
		const tls: unknown = connectionSettings?.tls;

		if (!connectionSettings || !isObject(tls)) {
			return;
		}

		const { certPath, keyPath } = tls as Partial<ChTlsSettings>;

		if (!certPath && !keyPath) {
			delete connectionSettings.tls;
		}
	});
}

function findTlsProblems(connectionSettings: ChConnectionSettings): string[] {
	const tls: unknown = connectionSettings.tls;

	if (tls == null) {
		return [];
	}

	if (!isObject(tls)) {
		return ['connectionSettings.tls is not an object'];
	}

	const { certPath, keyPath } = tls as Partial<ChTlsSettings>;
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
	const connectionSettings: ChConnectionSettings | undefined = entry.config?.connectionSettings;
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

function fromRespectJoins(respectJoins: boolean | undefined): JoinEdgeStyle {
	if (respectJoins === undefined) {
		return defaultJoinEdgeStyle;
	}

	return respectJoins ? 'COMMON' : 'NONE';
}

function resolveDisplaySettings(config: ConfigFile): void {
	config.databaseConfigs.forEach(({ config: dbConfig }) => {
		dbConfig.joinEdgeStyle ??= fromRespectJoins(dbConfig.respectJoins);
		dbConfig.respectJoins = dbConfig.joinEdgeStyle !== 'NONE';
		dbConfig.distributedEdgeStyle ??= defaultDistributedEdgeStyle;
		dbConfig.engineArgumentsStyle ??= defaultEngineArgumentsStyle;
	});
}

function substituteEnv(config: ConfigFile) {
	config.exportConfig ??= { ...defaultConfig.exportConfig };

	config.exportConfig.format = ENV.CHF_EXPORT_FORMAT ?? config.exportConfig.format ?? defaultConfig.exportConfig.format;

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

	config.materializedViewsConfig ??= {
		...defaultConfig.materializedViewsConfig,
	};

	config.materializedViewsConfig.renderMode =
		ENV.CHF_MAT_VIEWS_RENDER_MODE ??
		config.materializedViewsConfig.renderMode ??
		defaultConfig.materializedViewsConfig.renderMode;

	config.mcpConfig ??= { ...defaultConfig.mcpConfig };

	config.mcpConfig.enabled = ENV.CHF_MCP_ENABLED ?? config.mcpConfig.enabled ?? defaultConfig.mcpConfig.enabled;

	config.mcpConfig.token = ENV.CHF_MCP_TOKEN ?? config.mcpConfig.token;
}

let cachedConfig: ConfigFile | null = null;

export function getConfig(): ConfigFile {
	if (cachedConfig) {
		return cachedConfig;
	}

	const config = loadConfigFile() ?? structuredClone(defaultConfig);

	removeBadlyShapedValues(config);
	setupDbConfigs(config);
	removeBlankTlsSettings(config);
	removeInvalidDbConfigs(config);
	resolveDisplaySettings(config);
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
