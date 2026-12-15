'use client';

import { useTransition, useState, useEffect } from 'react';
import { Alert } from '@mui/material';
import { ChTableNodeProps } from './components/ChTableNode';
import DatabaseSelector from './components/DatabaseSelector';
import LoadingOverlay from './components/LoadingOverlay';
import ChFlowProvider, { ChFlowProps } from './components/ChFlow';
import { ChModel } from './classes/ChModel';
import { formatRefreshStrategy } from './classes/ChRefresh';
import { getEngineRepresentation, stripOuterParentheses } from './utils/engine';
import { suppressNativeContextMenu } from './utils/contextMenu';

import {
	getDatabaseInfo,
	getAvailableDatabases,
	type AppSettings,
	type DatabaseInfoResult,
	getAppSettings,
} from '@/app/actions';

export default function Home() {
	const [isPending, startTransition] = useTransition();

	const [flowProps, setFlowProps] = useState<ChFlowProps>({
		tableNodes: [],
		transitions: [],
		joinTransitions: [],
		distributedTransitions: [],
		dashJoins: false,
		distributedEdgeStyle: 'DOTTED',
		appSettings: null,
		dbConfigName: null,
	});

	const [currentDb, setCurrentDb] = useState<string>('no-db-selected');
	const [requestedDb, setRequestedDb] = useState<string | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [laidOutDb, setLaidOutDb] = useState<string | null>(null);

	const isLoading: boolean =
		requestedDb !== null || (flowProps.dbConfigName !== null && flowProps.dbConfigName !== laidOutDb);

	const [databases, setDatabases] = useState<string[]>([]);
	const [appSettings, setAppSettings] = useState<AppSettings | null>(null);

	useEffect(() => {
		document.addEventListener('contextmenu', suppressNativeContextMenu);

		return () => document.removeEventListener('contextmenu', suppressNativeContextMenu);
	}, []);

	useEffect(() => {
		(async () => {
			try {
				const dbs = await getAvailableDatabases();
				setDatabases(dbs);

				const aps = await getAppSettings();
				setAppSettings(aps);

				setFlowProps({
					tableNodes: [],
					transitions: [],
					joinTransitions: [],
					distributedTransitions: [],
					dashJoins: false,
					distributedEdgeStyle: 'DOTTED',
					appSettings: aps,
					dbConfigName: null,
				});
			} catch (error) {
				console.error('Failed to initialize app settings:', error);
			}
		})();
	}, []);

	const onDbSelect = (dbConfigName: string): void => {
		if (!appSettings) {
			return;
		}

		setRequestedDb(dbConfigName);
		setLoadError(null);

		startTransition(async () => {
			const result = await getDatabaseInfo(dbConfigName).catch((error: unknown): DatabaseInfoResult => {
				console.error(`Failed to load database "${dbConfigName}":`, error);

				return { ok: false, error: 'An unexpected error occurred.' };
			});

			setRequestedDb((requested) => (requested === dbConfigName ? null : requested));

			if (!result.ok) {
				setLoadError(`Could not load "${dbConfigName}". ${result.error}`);
				return;
			}

			setLoadError(null);

			const dbInfo = result.info;
			const presentationDatabase = dbInfo.presentationDatabase;
			const model = new ChModel(
				dbInfo.tables,
				dbInfo.columns,
				dbInfo.respectJoins,
				dbInfo.distributedEdgeStyle !== 'NONE',
			);

			const tableNodes = model.getTables<ChTableNodeProps>((entry) => {
				const table = entry.table;
				const engine = getEngineRepresentation(table.engine, table.engineFull, dbInfo.engineArgumentsStyle);

				return {
					table: {
						fullName: entry.fullName,
						presentationName: presentationDatabase
							? trimNamePrefix(entry.fullName, `${presentationDatabase}.`)
							: entry.fullName,
						engine: engine.label,
						engineArguments: engine.hiddenArguments,
						engineRowArguments: engine.rowArguments,
						hasOwnData: table.hasOwnData,
						hasStats: Boolean(table.hasStats) || entry.kind === 'refreshable-materialized-view',
						columns: entry.columns.map((column) => ({
							position: column.position,
							name: column.name,
							type: column.type,
							defaultKind: column.defaultKind,
							defaultExpression: column.defaultExpression,
						})),
						primaryKey: stripOuterParentheses(table.primaryKey),
						sortingKey: stripOuterParentheses(table.sortingKey),
						partitionKey: stripOuterParentheses(table.partitionKey),
						samplingKey: stripOuterParentheses(table.samplingKey),
						refreshable:
							entry.kind === 'refreshable-materialized-view'
								? {
										description: formatRefreshStrategy(entry.refresh),
										hasSchedule: entry.refresh.schedule !== null,
									}
								: null,
						asSelect: table.asSelect,
						createCommand: table.createCommand,
						materializedViewsConfig: appSettings.materializedViewsConfig,
					},
				};
			});

			const transitions = model.getTransitions();
			const joinTransitions = model.getJoinTransitions();
			const distributedTransitions = model.getDistributedTransitions();

			setFlowProps({
				tableNodes: tableNodes,
				transitions: transitions,
				joinTransitions: joinTransitions,
				distributedTransitions: distributedTransitions,
				dashJoins: dbInfo.joinEdgeStyle === 'DASHED',
				distributedEdgeStyle: dbInfo.distributedEdgeStyle,
				appSettings: appSettings,
				dbConfigName: dbConfigName,
			});

			setCurrentDb(dbConfigName);
		});
	};

	return (
		<div style={{ position: 'relative', height: '100vh' }}>
			{appSettings && (
				<>
					<DatabaseSelector
						databases={databases}
						selected={requestedDb ?? flowProps.dbConfigName ?? ''}
						callback={onDbSelect}
					/>

					{loadError && (
						<Alert
							severity="error"
							onClose={() => setLoadError(null)}
							style={{ position: 'absolute', top: 50, left: 10, zIndex: 10, maxWidth: 'calc(100% - 20px)' }}
						>
							{loadError}
						</Alert>
					)}

					<ChFlowProvider key={currentDb} {...flowProps} onLayoutReady={setLaidOutDb} />

					{isLoading && <LoadingOverlay backgroundColor={appSettings.canvasConfig.backgroundColor} />}
				</>
			)}
		</div>
	);
}

function trimNamePrefix(input: string, prefix: string): string {
	if (input.startsWith(prefix)) {
		return input.slice(prefix.length);
	}
	return input;
}
