'use client';

import { useTransition, useState, useEffect, useRef } from 'react';
import { Alert } from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import DifferenceOutlinedIcon from '@mui/icons-material/DifferenceOutlined';
import SwapHorizIcon from '@mui/icons-material/SwapHoriz';
import { ChTableNodeProps } from './components/ChTableNode';
import DatabaseSelector from './components/DatabaseSelector';
import LoadingOverlay from './components/LoadingOverlay';
import ToolbarButton from './components/ToolbarButton';
import ChFlowProvider, { ChFlowProps } from './components/ChFlow';
import { ChModel } from './schema/ChModel';
import { suppressNativeContextMenu } from './utils/contextMenu';
import { toTableProps } from './utils/tableProps';
import { buildComparisonFlow, type ComparisonFlowResult } from './utils/comparison';
import { selectSandboxObjects } from './sandbox/selection';
import { useSandbox } from './sandbox/useSandbox';

import {
	getDatabaseInfo,
	getComparisonInfo,
	getAvailableDatabases,
	type AppSettings,
	type ComparisonInfoResult,
	type DatabaseInfoResult,
	getAppSettings,
} from '@/app/actions';

type CanvasSource = {
	base: string;
	target: string | null;
};

type LoadResult = { ok: true; flowProps: ChFlowProps } | { ok: false; error: string };

const unexpectedError = 'An unexpected error occurred.';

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
	const [request, setRequest] = useState<CanvasSource | null>(null);
	const [shown, setShown] = useState<CanvasSource | null>(null);
	const [comparing, setComparing] = useState<boolean>(false);
	const [summarySlot, setSummarySlot] = useState<HTMLElement | null>(null);
	const latestRequest = useRef<number>(0);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [laidOutDb, setLaidOutDb] = useState<string | null>(null);
	const { sandbox, open: openSandbox, select: selectInSandbox, close: closeSandbox } = useSandbox();

	const isLoading: boolean =
		request !== null || (flowProps.dbConfigName !== null && flowProps.dbConfigName !== laidOutDb);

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

	const loadDatabase = async (dbConfigName: string, settings: AppSettings): Promise<LoadResult> => {
		const result = await getDatabaseInfo(dbConfigName).catch((error: unknown): DatabaseInfoResult => {
			console.error(`Failed to load database "${dbConfigName}":`, error);

			return { ok: false, error: unexpectedError };
		});

		if (!result.ok) {
			return { ok: false, error: `Could not load "${dbConfigName}". ${result.error}` };
		}

		const dbInfo = result.info;
		const presentationDatabase = dbInfo.presentationDatabase;
		const model = new ChModel(
			dbInfo.tables,
			dbInfo.columns,
			dbInfo.respectJoins,
			dbInfo.distributedEdgeStyle !== 'NONE',
		);

		const tableNodes = model.getTables<ChTableNodeProps>((entry) => ({
			table: toTableProps(entry, {
				presentationName: presentationDatabase
					? trimNamePrefix(entry.fullName, `${presentationDatabase}.`)
					: entry.fullName,
				engineArgumentsStyle: dbInfo.engineArgumentsStyle,
				materializedViewsConfig: settings.materializedViewsConfig,
			}),
		}));

		return {
			ok: true,
			flowProps: {
				tableNodes,
				transitions: model.getTransitions(),
				joinTransitions: model.getJoinTransitions(),
				distributedTransitions: model.getDistributedTransitions(),
				dashJoins: dbInfo.joinEdgeStyle === 'DASHED',
				distributedEdgeStyle: dbInfo.distributedEdgeStyle,
				sandboxSelection: settings.sandboxEnabled
					? selectSandboxObjects(new ChModel(dbInfo.tables, dbInfo.columns, true))
					: null,
				appSettings: settings,
				dbConfigName,
			},
		};
	};

	const loadComparison = async (base: string, target: string, settings: AppSettings): Promise<LoadResult> => {
		const result = await getComparisonInfo(base, target).catch((error: unknown): ComparisonInfoResult => {
			console.error(`Failed to compare "${base}" with "${target}":`, error);

			return { ok: false, error: unexpectedError };
		});

		const comparison: ComparisonFlowResult = result.ok
			? buildComparisonFlow(result.base, result.target, settings.materializedViewsConfig)
			: result;

		if (!comparison.ok) {
			return { ok: false, error: `Could not compare "${base}" with "${target}". ${comparison.error}` };
		}

		const baseInfo = (result as Extract<ComparisonInfoResult, { ok: true }>).base.info;

		return {
			ok: true,
			flowProps: {
				...comparison.flow,
				dashJoins: baseInfo.joinEdgeStyle === 'DASHED',
				distributedEdgeStyle: baseInfo.distributedEdgeStyle,
				appSettings: settings,
				comparedNames: { base, target },
				dbConfigName: `${base} vs ${target}`,
			},
		};
	};

	const show = (source: CanvasSource, onLoaded?: () => void): void => {
		if (!appSettings) {
			return;
		}

		const requestId: number = ++latestRequest.current;

		setRequest(source);
		setLoadError(null);

		startTransition(async () => {
			const result: LoadResult = source.target
				? await loadComparison(source.base, source.target, appSettings)
				: await loadDatabase(source.base, appSettings);

			if (requestId !== latestRequest.current) {
				return;
			}

			setRequest(null);

			if (!result.ok) {
				setLoadError(result.error);
				return;
			}

			setLoadError(null);
			closeSandbox();
			setFlowProps(result.flowProps);
			setShown(source);
			setCurrentDb(JSON.stringify(source));
			onLoaded?.();
		});
	};

	const current: CanvasSource | null = request ?? shown;
	const baseDb: string = current?.base ?? '';
	const targetDb: string = comparing ? (current?.target ?? '') : '';

	const onBaseSelect = (dbConfigName: string): void => {
		show({ base: dbConfigName, target: targetDb || null });
	};

	const onTargetSelect = (dbConfigName: string): void => {
		show({ base: baseDb, target: dbConfigName });
	};

	const flipComparison = (): void => {
		show({ base: targetDb, target: baseDb });
	};

	const cancelComparison = (): void => {
		setLoadError(null);

		if (shown?.target) {
			show({ base: shown.base, target: null }, () => setComparing(false));
		} else {
			setComparing(false);
			latestRequest.current++;
			setRequest(null);
		}
	};

	return (
		<div style={{ position: 'relative', height: '100vh' }}>
			{appSettings && (
				<>
					<div
						style={{
							position: 'absolute',
							top: 10,
							left: 10,
							zIndex: 10,
							display: 'flex',
							alignItems: 'center',
							flexWrap: 'wrap',
							gap: 8,
							maxWidth: 'calc(100% - 20px)',
						}}
					>
						<DatabaseSelector
							databases={databases.filter((db) => db !== targetDb)}
							selected={baseDb}
							callback={onBaseSelect}
						/>

						{comparing && !sandbox && (
							<>
								<ToolbarButton label="Flip databases" disabled={!targetDb} onClick={flipComparison}>
									<SwapHorizIcon />
								</ToolbarButton>
								<DatabaseSelector
									databases={databases.filter((db) => db !== baseDb)}
									selected={targetDb}
									placeholder="Compare with"
									callback={onTargetSelect}
								/>
							</>
						)}

						{shown !== null && databases.length > 1 && !sandbox && (
							<ToolbarButton
								key={comparing ? 'cancel' : 'add'}
								label={comparing ? 'Cancel comparison' : 'Add to comparison'}
								onClick={comparing ? cancelComparison : () => setComparing(true)}
							>
								{comparing ? <CloseIcon /> : <DifferenceOutlinedIcon />}
							</ToolbarButton>
						)}

						{sandbox && (
							<>
								<span
									style={{
										display: 'flex',
										alignItems: 'center',
										height: 30,
										padding: '0 10px',
										borderRadius: 4,
										backgroundColor: '#383838',
										color: '#fff',
										fontSize: 14,
									}}
								>
									Sandbox: {findPresentationName(flowProps.tableNodes, sandbox.start)}
								</span>
								<ToolbarButton label="Close sandbox" onClick={closeSandbox}>
									<CloseIcon />
								</ToolbarButton>
							</>
						)}

						{comparing && shown?.target && !request && <div ref={setSummarySlot} style={{ display: 'contents' }} />}
					</div>

					{loadError && (
						<Alert
							severity="error"
							onClose={() => setLoadError(null)}
							style={{ position: 'absolute', top: 50, left: 10, zIndex: 10, maxWidth: 'calc(100% - 20px)' }}
						>
							{loadError}
						</Alert>
					)}

					<ChFlowProvider
						key={currentDb}
						{...flowProps}
						summarySlot={summarySlot}
						sandbox={sandbox}
						onSandboxOpen={(start, selected) => {
							if (flowProps.dbConfigName) {
								openSandbox(flowProps.dbConfigName, start, selected);
							}
						}}
						onSandboxSelect={selectInSandbox}
						onLayoutReady={setLaidOutDb}
					/>

					{isLoading && <LoadingOverlay backgroundColor={appSettings.canvasConfig.backgroundColor} />}
				</>
			)}
		</div>
	);
}

function findPresentationName(tableNodes: ChTableNodeProps[], fullName: string): string {
	return tableNodes.find((node) => node.table.fullName === fullName)?.table.presentationName ?? fullName;
}

function trimNamePrefix(input: string, prefix: string): string {
	if (input.startsWith(prefix)) {
		return input.slice(prefix.length);
	}
	return input;
}
