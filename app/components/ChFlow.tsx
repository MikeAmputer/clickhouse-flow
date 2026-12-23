import { ChTableNodeProps, handleId, statsHandleId } from './ChTableNode';
import { FadedTablesContext, type ChTableProps } from './ChTable';
import ChSandboxPanel from './sandbox/ChSandboxPanel';
import { edgeTypes, nodeTypes, type CustomNodeType } from '../nodes';
import { statsInputHandleId, type ChStatsNodeData } from './ChStatsNode';
import { statsEdgeStyle } from './ChStatsEdge';
import { formatTableStats } from '../utils/tableStats';
import type { EdgeBox, EdgePoint } from '../utils/floatingEdge';
import { findFreeSpot, type BoxSize } from '../utils/freeSpot';
import { exportReactFlow, type ExportScope } from '../utils/export';
import { exportWithSettledLayout } from '../utils/exportLayout';
import { flowMenuActions, type ExportFormat, type MenuHandlers } from '../utils/flowMenu';
import { findBoxAt, type IdBox } from '../utils/hitTest';
import ChContextMenu, { type ContextMenuState } from './ChContextMenu';
import ChDiffPanel, { DiffPanelContext, type ComparedNames } from './ChDiffPanel';
import { getTableStats, type AppSettings, type TableStatsResult } from '../actions';
import type { DistributedEdgeStyle } from '../config';
import { diffColors } from '../ui/diffColors';
import type { ComparisonStatus, ComparisonSummary as ComparisonSummaryData, EdgeStatus } from '../utils/comparison';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { createPortal, flushSync } from 'react-dom';
import ComparisonSummary from './ComparisonSummary';
import ChSearch, { SearchContext, type SearchContextValue } from './ChSearch';
import { findMatches, sortByLineage, type NodePosition, type SearchMatches } from '../utils/search';
import {
	assignHandles,
	countHandleSlots,
	layoutTables,
	routeTransitions,
	type EdgeRoute,
	type HandleSlots,
	type NodeBox,
	type NodeSize,
} from '../utils/tableLayout';
import { findSatelliteAnchors } from '../utils/satellites';
import { findSandboxObject, listSandboxTables, type SandboxSelection } from '../sandbox/selection';
import type { ActiveSandbox } from '../sandbox/useSandbox';

import {
	ReactFlow,
	ReactFlowProvider,
	Node,
	Edge,
	EdgeMarker,
	useNodesState,
	useEdgesState,
	useReactFlow,
	Panel,
	useNodesInitialized,
	MarkerType,
} from '@xyflow/react';

import '@xyflow/react/dist/style.css';

import { CircularProgress, Stack } from '@mui/material';

const multiSelectionKeys: string[] = ['Shift', 'Meta', 'Control'];

const arrowMarker: EdgeMarker = { type: MarkerType.ArrowClosed, width: 25, height: 25, color: '#000' };

const distributedStrokes: Record<DistributedEdgeStyle, CSSProperties> = {
	NONE: {},
	COMMON: {},
	DASHED: { strokeDasharray: '6 4' },
	DOTTED: { strokeDasharray: '1 6', strokeLinecap: 'round', strokeWidth: 2 },
};

const edgeColors: Record<EdgeStatus, string> = {
	added: diffColors.added.strong,
	removed: diffColors.removed.strong,
	changed: diffColors.changed.strong,
	same: '#000',
};

const statsNodePrefix = 'stats:';

const statsNodeId = (tableId: string): string => `${statsNodePrefix}${tableId}`;

const tableOfNode = (nodeId: string): string =>
	nodeId.startsWith(statsNodePrefix) ? nodeId.slice(statsNodePrefix.length) : nodeId;

const statsEdgeId = (tableId: string): string => `stats-edge:${tableId}`;

const statsNodeGap: number = 40;

const statsNodeSize: BoxSize = { width: 260, height: 140 };

export type ChFlowProps = {
	tableNodes: ChTableNodeProps[];
	transitions: [source: string, target: string][];
	joinTransitions: [source: string, target: string][];
	distributedTransitions: [source: string, target: string][];
	dashJoins: boolean;
	distributedEdgeStyle: DistributedEdgeStyle;
	edgeStatuses?: ReadonlyMap<string, EdgeStatus>;
	comparedNames?: ComparedNames;
	summary?: ComparisonSummaryData;
	sandboxSelection?: SandboxSelection | null;
	appSettings: AppSettings | null;
	dbConfigName: string | null;
};

export type ChFlowProviderProps = ChFlowProps & {
	summarySlot?: HTMLElement | null;
	sandbox?: ActiveSandbox | null;
	onSandboxOpen?: (start: string, selected?: string) => void;
	onSandboxSelect?: (table: string) => void;
	onLayoutReady: (dbConfigName: string) => void;
};

function findTablesWithStatus(tableNodes: ChTableNodeProps[], status: ComparisonStatus): SearchMatches {
	return {
		tables: new Set(tableNodes.filter((node) => node.table.diff?.status === status).map((node) => node.table.fullName)),
		columns: new Map(),
	};
}

function composeNodes(tableNodes: ChTableNodeProps[], handleSlots: Map<string, HandleSlots>): CustomNodeType[] {
	return tableNodes.map((node) => ({
		id: node.table.fullName,
		type: 'ch-table',
		data: { ...node, handleSlots: handleSlots.get(node.table.fullName) ?? null },
		style: { border: '0px solid #777' },
		position: { x: 0, y: 0 },
	}));
}

const ChFlow: React.FC<ChFlowProviderProps> = ({
	tableNodes,
	transitions,
	joinTransitions,
	distributedTransitions,
	dashJoins,
	distributedEdgeStyle,
	edgeStatuses,
	comparedNames,
	summary,
	summarySlot,
	sandboxSelection,
	sandbox,
	onSandboxOpen,
	onSandboxSelect,
	appSettings,
	dbConfigName,
	onLayoutReady,
}) => {
	const anchors = useMemo<Map<string, string>>(
		() =>
			findSatelliteAnchors(
				tableNodes.map((node) => ({ id: node.table.fullName, engine: node.table.engine })),
				distributedTransitions,
			),
		[tableNodes, distributedTransitions],
	);

	const routes = useMemo<EdgeRoute[]>(
		() =>
			routeTransitions(
				tableNodes.map((node) => node.table.fullName),
				transitions,
				anchors,
			),
		[tableNodes, transitions, anchors],
	);

	const [initialNodes] = useState<CustomNodeType[]>(() =>
		composeNodes(tableNodes, countHandleSlots(transitions, routes)),
	);

	const calculateEdges = (boxes: Map<string, NodeBox>): Edge[] => {
		const dashedKeys: Set<string> = new Set(
			dashJoins ? joinTransitions.map((transition) => JSON.stringify(transition)) : [],
		);
		const distributedKeys: Set<string> = new Set(
			distributedTransitions.map((transition) => JSON.stringify(transition)),
		);

		return assignHandles(boxes, transitions, routes).map(
			({ source, target, sourceIndex, targetIndex, sourceSide, targetSide }, index) => {
				const key: string = JSON.stringify([source, target]);
				const isDistributed: boolean = distributedKeys.has(key);
				const color: string = edgeColors[edgeStatuses?.get(key) ?? 'same'];

				return {
					id: `edge-${index}`,
					source,
					sourceHandle: handleId(source, sourceSide, 'source', sourceIndex),
					target,
					targetHandle: handleId(target, targetSide, 'target', targetIndex),
					animated: false,
					style: {
						stroke: color,
						strokeDasharray: dashedKeys.has(key) ? '6 4' : undefined,
						...(isDistributed ? distributedStrokes[distributedEdgeStyle] : {}),
					},
					markerEnd: isDistributed ? undefined : { ...arrowMarker, color },
				};
			},
		);
	};

	const [nodes, , onNodesChange] = useNodesState<CustomNodeType>(initialNodes);
	const [edges, , onEdgesChange] = useEdgesState<Edge>([]);

	const reactFlowInstance = useReactFlow();
	const nodesInitialized = useNodesInitialized({ includeHiddenNodes: false });
	const layoutDone = useRef<boolean>(false);

	const reportLayoutReady = (): void => {
		if (dbConfigName) {
			onLayoutReady(dbConfigName);
		}
	};

	useEffect(
		() => {
			if (nodesInitialized) {
				if (layoutDone.current) {
					return;
				}

				layoutDone.current = true;

				const flowNodes = reactFlowInstance.getNodes();

				const sizes: Map<string, NodeSize> = new Map(
					flowNodes.map((node): [string, NodeSize] => {
						const bounds = reactFlowInstance.getNodesBounds([node]);

						return [node.id, { width: bounds.width, height: bounds.height }];
					}),
				);

				const boxes = layoutTables(sizes, transitions, joinTransitions, anchors);

				boxes.forEach(({ x, y }, name) => {
					reactFlowInstance.updateNode(name, { position: { x, y } });
				});

				reactFlowInstance.setEdges(calculateEdges(boxes));

				const fitted: Promise<boolean> = appSettings?.canvasConfig.autoFitView
					? reactFlowInstance.fitView()
					: Promise.resolve(false);

				fitted.then(() => requestAnimationFrame(reportLayoutReady));
			} else if (tableNodes.length === 0) {
				reportLayoutReady();
			}
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[nodesInitialized],
	);

	const sandboxStart: string | null = sandbox?.start ?? null;

	const lineage = useMemo<ReadonlySet<string> | null>(
		() => (sandboxStart === null ? null : new Set(sandboxSelection?.lineages.get(sandboxStart))),
		[sandboxStart, sandboxSelection],
	);

	const shownTableNodes = useMemo<ChTableNodeProps[]>(
		() => (lineage ? tableNodes.filter((node) => lineage.has(node.table.fullName)) : tableNodes),
		[tableNodes, lineage],
	);

	const isShown = (nodeId: string): boolean => !lineage || lineage.has(tableOfNode(nodeId));

	const sandboxObjects = sandbox?.objects;

	const fadedTables = useMemo<ReadonlySet<string>>(
		() =>
			new Set(
				Array.from(lineage ?? []).filter((name) => {
					const object: string | null = sandboxSelection ? findSandboxObject(sandboxSelection, name) : null;

					return object === null || sandboxObjects?.get(object)?.problem != null;
				}),
			),
		[lineage, sandboxSelection, sandboxObjects],
	);

	const tablesByName = useMemo<ReadonlyMap<string, ChTableProps>>(
		() => new Map(tableNodes.map((node): [string, ChTableProps] => [node.table.fullName, node.table])),
		[tableNodes],
	);

	const selectOnCanvas = useCallback(
		(table: string): void => {
			reactFlowInstance.setNodes((current) => current.map((node) => ({ ...node, selected: node.id === table })));
		},
		[reactFlowInstance],
	);

	useEffect(() => {
		if (!lineage || sandboxStart === null) {
			return;
		}

		let isClosed: boolean = false;
		const viewport = reactFlowInstance.getViewport();
		const isOutside = (nodeId: string): boolean => !lineage.has(tableOfNode(nodeId));

		reactFlowInstance.setNodes((current) =>
			current.map((node) =>
				isOutside(node.id) ? { ...node, selectable: false, style: { ...node.style, visibility: 'hidden' } } : node,
			),
		);
		reactFlowInstance.setEdges((current) => current.map((edge) => ({ ...edge, hidden: isOutside(edge.source) })));
		selectOnCanvas(sandboxStart);

		requestAnimationFrame(() => {
			requestAnimationFrame(() => {
				if (!isClosed) {
					reactFlowInstance.fitView({ nodes: Array.from(lineage, (id) => ({ id })), duration: 300 });
				}
			});
		});

		return () => {
			isClosed = true;

			reactFlowInstance.setNodes((current) =>
				current.map((node) =>
					isOutside(node.id)
						? { ...node, selectable: undefined, style: { ...node.style, visibility: undefined } }
						: node,
				),
			);
			reactFlowInstance.setEdges((current) => current.map((edge) => ({ ...edge, hidden: false })));
			reactFlowInstance.setViewport(viewport);
		};
	}, [lineage, sandboxStart, reactFlowInstance, selectOnCanvas]);

	const [isExporting, setIsExporting] = useState<boolean>(false);
	const [locked, setLocked] = useState<boolean>(false);

	const [searchOpen, setSearchOpen] = useState<boolean>(false);
	const [searchQuery, setSearchQuery] = useState<string>('');
	const [focusedStatus, setFocusedStatus] = useState<ComparisonStatus | null>(null);
	const [activeMatchIndex, setActiveMatchIndex] = useState<number>(0);
	const [searchSuspended, setSearchSuspended] = useState<boolean>(false);
	const searchInputRef = useRef<HTMLInputElement>(null);

	const hasTables: boolean = tableNodes.length > 0;
	const hasSettings: boolean = appSettings != null;

	const matches = useMemo<SearchMatches | null>(
		() =>
			focusedStatus
				? findTablesWithStatus(tableNodes, focusedStatus)
				: findMatches(
						shownTableNodes.map((node) => node.table),
						searchQuery,
					),
		[tableNodes, shownTableNodes, searchQuery, focusedStatus],
	);

	const matchIds = useMemo<string[]>(
		() =>
			sortByLineage(
				matches?.tables ?? [],
				new Map(nodes.map((node): [string, NodePosition] => [node.id, node.position])),
				transitions,
			),
		[matches, nodes, transitions],
	);

	const activeTable: string | null = matchIds[activeMatchIndex] ?? null;

	const searchContextValue = useMemo<SearchContextValue>(
		() => ({
			query: searchSuspended ? '' : searchQuery.trim(),
			matches: searchSuspended ? null : matches,
			activeTable: searchSuspended ? null : activeTable,
		}),
		[searchSuspended, searchQuery, matches, activeTable],
	);

	const centerOnTable = (id: string): void => {
		const node = reactFlowInstance.getNode(id);

		if (!node) {
			return;
		}

		const width: number = node.measured?.width ?? 250;
		const height: number = node.measured?.height ?? 100;

		reactFlowInstance.setCenter(node.position.x + width / 2, node.position.y + height / 2, {
			zoom: Math.min(1, Math.max(reactFlowInstance.getZoom(), 0.7)),
			duration: 300,
		});
	};

	const closeSearch = useCallback((): void => {
		setSearchOpen(false);
		setSearchQuery('');
		setFocusedStatus(null);
		setActiveMatchIndex(0);
	}, []);

	const centerOnFirst = (nextMatches: SearchMatches | null): void => {
		const positions: Map<string, NodePosition> = new Map(
			reactFlowInstance.getNodes().map((node): [string, NodePosition] => [node.id, node.position]),
		);

		const ids = sortByLineage(nextMatches?.tables ?? [], positions, transitions);

		setActiveMatchIndex(0);

		if (ids.length > 0) {
			centerOnTable(ids[0]);
		}
	};

	const changeSearchQuery = (query: string): void => {
		setSearchQuery(query);
		centerOnFirst(
			findMatches(
				shownTableNodes.map((node) => node.table),
				query,
			),
		);
	};

	const stepMatch = (delta: number): void => {
		if (matchIds.length === 0) {
			return;
		}

		const next: number = (activeMatchIndex + delta + matchIds.length) % matchIds.length;

		setActiveMatchIndex(next);
		centerOnTable(matchIds[next]);
	};

	const focusStatus = (status: ComparisonStatus): void => {
		if (status === focusedStatus) {
			stepMatch(1);
			return;
		}

		closeSearch();
		setFocusedStatus(status);
		centerOnFirst(findTablesWithStatus(tableNodes, status));
	};

	useEffect(() => {
		if (!hasSettings || !hasTables) {
			return;
		}

		const onKeyDown = (event: KeyboardEvent): void => {
			if (event.target instanceof Element && event.target.closest('.MuiModal-root')) {
				return;
			}

			if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
				event.preventDefault();
				setFocusedStatus(null);
				setSearchOpen(true);

				requestAnimationFrame(() => {
					searchInputRef.current?.focus();
					searchInputRef.current?.select();
				});
			}
		};

		window.addEventListener('keydown', onKeyDown);

		return () => window.removeEventListener('keydown', onKeyDown);
	}, [hasSettings, hasTables]);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent): void => {
			if (
				event.key !== 'Escape' ||
				(event.target instanceof Element && event.target.closest('.MuiModal-root, .nokey'))
			) {
				return;
			}

			event.stopPropagation();

			if (reactFlowInstance.getNodes().some((node) => node.selected)) {
				reactFlowInstance.setNodes((current) => current.map((node) => ({ ...node, selected: false })));
				reactFlowInstance.setEdges((current) => current.map((edge) => ({ ...edge, selected: false })));
			} else {
				closeSearch();
			}
		};

		window.addEventListener('keydown', onKeyDown, true);

		return () => window.removeEventListener('keydown', onKeyDown, true);
	}, [reactFlowInstance, closeSearch]);

	useEffect(() => {
		if (!hasTables || locked) {
			return;
		}

		const onKeyDown = (event: KeyboardEvent): void => {
			if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'a') {
				return;
			}

			if (
				event.target instanceof Element &&
				(event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') ||
					event.target.closest('.MuiModal-root, .nokey'))
			) {
				return;
			}

			event.preventDefault();
			reactFlowInstance.setNodes((current) =>
				current.map((node) => ({ ...node, selected: node.style?.visibility !== 'hidden' })),
			);
		};

		window.addEventListener('keydown', onKeyDown);

		return () => window.removeEventListener('keydown', onKeyDown);
	}, [reactFlowInstance, hasTables, locked]);

	const [menu, setMenu] = useState<ContextMenuState | null>(null);

	const [diffTableId, setDiffTableId] = useState<string | null>(null);
	const diffTable: ChTableProps | undefined = tableNodes.find((node) => node.table.fullName === diffTableId)?.table;

	const statsTableIds = useMemo<ReadonlySet<string>>(
		() => new Set(tableNodes.filter((node) => node.table.hasStats).map((node) => node.table.fullName)),
		[tableNodes],
	);

	const sandboxTableIds = useMemo<ReadonlySet<string> | null>(
		() => (sandboxSelection && sandboxStart === null ? listSandboxTables(sandboxSelection) : null),
		[sandboxSelection, sandboxStart],
	);

	const openMenu = (event: MouseEvent | globalThis.MouseEvent, nodeId: string | null): void => {
		event.preventDefault();

		setMenu({
			x: event.clientX,
			y: event.clientY,
			context: {
				nodeId,
				tableId: nodeId != null && reactFlowInstance.getNode(nodeId)?.type === 'ch-table' ? nodeId : null,
				statsOfTableId:
					nodeId != null && reactFlowInstance.getNode(nodeId)?.type === 'ch-stats'
						? nodeId.slice(statsNodePrefix.length)
						: null,
				selectedStatsOf: reactFlowInstance
					.getNodes()
					.filter((node) => node.selected && node.type === 'ch-stats')
					.map((node) => node.id.slice(statsNodePrefix.length)),
				selectedIds: reactFlowInstance
					.getNodes()
					.filter((node) => node.selected)
					.map((node) => node.id),
				statsTableIds,
				sandboxTableIds,
				locked,
			},
		});
	};

	const openNodeMenu = (event: MouseEvent, node: Node): void => openMenu(event, node.id);

	const openSelectionMenu = (event: MouseEvent): void => {
		const point = reactFlowInstance.screenToFlowPosition({ x: event.clientX, y: event.clientY });

		const boxes: IdBox[] = reactFlowInstance
			.getNodes()
			.filter((node) => isShown(node.id))
			.map((node) => ({
				id: node.id,
				x: node.position.x,
				y: node.position.y,
				width: node.measured?.width ?? 250,
				height: node.measured?.height ?? 100,
			}));

		openMenu(event, findBoxAt(boxes, point));
	};

	const findStatsTable = (tableId: string): ChTableProps | undefined =>
		tableNodes.find((node) => node.table.fullName === tableId && node.table.hasStats)?.table;

	const removeStatsOfDeletedTables = (deleted: Node[]): void => {
		const orphans: { id: string }[] = deleted
			.filter((node) => node.type === 'ch-table')
			.map((node) => ({ id: statsNodeId(node.id) }))
			.filter((orphan) => reactFlowInstance.getNode(orphan.id));

		if (orphans.length > 0) {
			reactFlowInstance.deleteElements({ nodes: orphans });
		}
	};

	const showStats = (tableId: string, placed: EdgeBox[]): void => {
		const table = findStatsTable(tableId);
		const tableNode = reactFlowInstance.getNode(tableId);

		if (!dbConfigName || !table || !tableNode) {
			return;
		}

		const id: string = statsNodeId(tableId);
		const loading: ChStatsNodeData = {
			title: `stats: ${table.presentationName}`,
			status: 'loading',
			lines: [],
			error: null,
		};

		if (reactFlowInstance.getNode(id)) {
			reactFlowInstance.updateNodeData(id, loading);
		} else {
			const toBox = (node: Node): EdgeBox => ({
				x: node.position.x,
				y: node.position.y,
				width: node.measured?.width ?? 250,
				height: node.measured?.height ?? 100,
			});

			const obstacles: EdgeBox[] = [...reactFlowInstance.getNodes().map(toBox), ...placed];
			const position: EdgePoint = findFreeSpot(toBox(tableNode), statsNodeSize, obstacles, statsNodeGap);

			placed.push({ ...position, ...statsNodeSize });

			reactFlowInstance.addNodes({
				id,
				type: 'ch-stats',
				position,
				data: loading,
			});

			reactFlowInstance.addEdges({
				id: statsEdgeId(tableId),
				type: 'ch-stats',
				source: tableId,
				sourceHandle: statsHandleId(tableId),
				target: id,
				targetHandle: statsInputHandleId,
				style: statsEdgeStyle,
				selectable: false,
				focusable: false,
			});
		}

		const update = (data: Partial<ChStatsNodeData>): void => {
			if (reactFlowInstance.getNode(id)) {
				reactFlowInstance.updateNodeData(id, data);
			}
		};

		getTableStats(dbConfigName, tableId)
			.then((result: TableStatsResult) => {
				if (!result.ok) {
					update({ status: 'error', error: result.error });
					return;
				}

				const lines = result.stats ? formatTableStats(result.stats) : [];

				update(lines.length > 0 ? { status: 'ready', lines } : { status: 'empty' });
			})
			.catch((error: unknown) => {
				console.error(`Failed to load stats of "${tableId}":`, error);
				update({ status: 'error', error: 'An unexpected error occurred.' });
			});
	};

	const exportFlow = async (format: ExportFormat, nodeIds?: string[]): Promise<void> => {
		if (!dbConfigName || !appSettings || isExporting) {
			return;
		}

		const scopeIds: ReadonlySet<string> | null = nodeIds ? new Set(nodeIds) : null;

		const scope: ExportScope | undefined = scopeIds
			? {
					nodeIds: scopeIds,
					edgeIds: new Set(
						reactFlowInstance
							.getEdges()
							.filter((edge) => scopeIds.has(edge.source) && scopeIds.has(edge.target))
							.map((edge) => edge.id),
					),
				}
			: undefined;

		setIsExporting(true);

		try {
			await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

			await exportWithSettledLayout({
				suspend: () => flushSync(() => setSearchSuspended(true)),
				resume: () => flushSync(() => setSearchSuspended(false)),
				getNodes: () => reactFlowInstance.getNodes(),
				run: () => {
					const current = reactFlowInstance.getNodes();

					return exportReactFlow(
						reactFlowInstance.getNodesBounds(scopeIds ? current.filter((node) => scopeIds.has(node.id)) : current),
						appSettings.exportConfig.padding,
						dbConfigName,
						format,
						scope,
					);
				},
			});
		} finally {
			setIsExporting(false);
		}
	};

	const listShownNodes = (): { id: string }[] | undefined =>
		lineage
			? reactFlowInstance
					.getNodes()
					.filter((node) => isShown(node.id))
					.map(({ id }) => ({ id }))
			: undefined;

	const selectInSandbox = (event: MouseEvent, node: Node): void => {
		if (sandbox && node.type === 'ch-table') {
			onSandboxSelect?.(node.id);
		}
	};

	const menuHandlers: MenuHandlers = {
		showStats: (tableIds) => {
			const placed: EdgeBox[] = [];

			tableIds.forEach((tableId) => showStats(tableId, placed));
		},
		fitView: () => {
			reactFlowInstance.fitView({ duration: 300, nodes: listShownNodes() });
		},
		toggleLock: () => {
			if (!locked) {
				reactFlowInstance.setNodes((current) => current.map((node) => ({ ...node, selected: false })));
			}

			setLocked(!locked);
		},
		closeStats: (tableIds) =>
			reactFlowInstance.deleteElements({ nodes: tableIds.map((id) => ({ id: statsNodeId(id) })) }),
		exportDiagram: (format, nodeIds) => {
			exportFlow(format, nodeIds ?? listShownNodes()?.map((node) => node.id));
		},
		openSandbox: (tableId) => onSandboxOpen?.(tableId),
	};

	return appSettings ? (
		<SearchContext.Provider value={searchContextValue}>
			<DiffPanelContext.Provider value={comparedNames ? setDiffTableId : null}>
				<FadedTablesContext.Provider value={fadedTables}>
					<div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
						<div style={{ flex: 1, minHeight: 0 }}>
							<ReactFlow
								id="clickhouse-dag-flow"
								className="ch-show-selection"
								multiSelectionKeyCode={multiSelectionKeys}
								style={{ background: appSettings.canvasConfig.backgroundColor }}
								nodes={nodes}
								edges={edges}
								onNodesChange={onNodesChange}
								onEdgesChange={onEdgesChange}
								nodeTypes={nodeTypes}
								edgeTypes={edgeTypes}
								onNodeClick={selectInSandbox}
								deleteKeyCode={sandbox ? null : 'Backspace'}
								onNodeContextMenu={openNodeMenu}
								onSelectionContextMenu={openSelectionMenu}
								onPaneContextMenu={(event) => openMenu(event, null)}
								onNodesDelete={removeStatsOfDeletedTables}
								minZoom={0.1}
								maxZoom={1}
								proOptions={{ hideAttribution: true }}
								snapGrid={[appSettings.canvasConfig.gridSize, appSettings!.canvasConfig.gridSize]}
								snapToGrid={appSettings.canvasConfig.snapToGrid}
								nodesDraggable={!locked}
								nodesConnectable={!locked}
								elementsSelectable={!locked}
							>
								{isExporting && (
									<Panel position="bottom-left" export-hide="true">
										<Stack direction="row" spacing={1} sx={{ alignItems: 'center', fontSize: 13, color: '#000' }}>
											<CircularProgress size={14} color="inherit" aria-label="Exporting" />
											<span>Exporting…</span>
										</Stack>
									</Panel>
								)}

								{searchOpen && (
									<Panel position="top-right" export-hide="true">
										<ChSearch
											query={searchQuery}
											onQueryChange={changeSearchQuery}
											matchCount={matchIds.length}
											activeIndex={activeMatchIndex}
											onNext={() => stepMatch(1)}
											onPrevious={() => stepMatch(-1)}
											onClose={closeSearch}
											inputRef={searchInputRef}
										/>
									</Panel>
								)}
							</ReactFlow>
						</div>

						{sandbox && sandboxSelection && dbConfigName && (
							<ChSandboxPanel
								configName={dbConfigName}
								allowsRealData={appSettings.sandboxAllowsRealData}
								maxRows={appSettings.sandboxMaxRows}
								sandbox={sandbox}
								selection={sandboxSelection}
								tables={tablesByName}
								onSelect={(table) => {
									selectOnCanvas(table);
									onSandboxSelect?.(table);
								}}
								onReopen={() => onSandboxOpen?.(sandbox.start, sandbox.selected)}
							/>
						)}
					</div>
				</FadedTablesContext.Provider>
			</DiffPanelContext.Provider>

			{comparedNames && diffTable?.diff?.definitions && (
				<ChDiffPanel
					table={diffTable}
					definitions={diffTable.diff.definitions}
					names={comparedNames}
					onClose={() => setDiffTableId(null)}
				/>
			)}

			{summary &&
				summarySlot &&
				createPortal(
					<ComparisonSummary
						summary={summary}
						focusedStatus={focusedStatus}
						matchCount={matchIds.length}
						activeIndex={activeMatchIndex}
						onSelect={focusStatus}
						onNext={() => stepMatch(1)}
						onPrevious={() => stepMatch(-1)}
						onClose={closeSearch}
					/>,
					summarySlot,
				)}

			<ChContextMenu state={menu} actions={flowMenuActions} handlers={menuHandlers} onClose={() => setMenu(null)} />
		</SearchContext.Provider>
	) : (
		<></>
	);
};

const ChFlowProvider: React.FC<ChFlowProviderProps> = (props) => {
	return (
		<ReactFlowProvider>
			<ChFlow {...props} />
		</ReactFlowProvider>
	);
};

export default ChFlowProvider;
