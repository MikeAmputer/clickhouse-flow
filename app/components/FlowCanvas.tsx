import { TableNodeProps, handleId, sideHandleId } from './TableNode';
import { FadedTablesContext, type TableProps } from './TableCard';
import SandboxPanel from './sandbox/SandboxPanel';
import { edgeTypes, nodeTypes, type CustomNodeType } from '../nodes';
import type { QueryNode } from './QueryNode';
import type { StatsNode, StatsNodeData } from './StatsNode';
import { sideInputHandleId } from './SideNodeFrame';
import { sideEdgeStyle } from './SideEdge';
import { formatTableStats } from '../canvas/tableStats';
import { estimateQuerySize } from '../canvas/querySize';
import type { EdgeBox, EdgePoint } from '../canvas/floatingEdge';
import { findFreeSpot, type BoxSize } from '../canvas/freeSpot';
import { exportReactFlow, type ExportScope } from '../canvas/export';
import { exportWithSettledLayout } from '../canvas/exportLayout';
import { flowMenuActions, type ExportFormat, type LockMode, type MenuHandlers } from '../canvas/flowMenu';
import { findBoxAt, type IdBox } from '../canvas/hitTest';
import { toColumnEdges, type ColumnLineStyles } from './columnLineage/columnEdges';
import { ColumnLineageContext } from './columnLineage/ColumnLineageContext';
import ColumnLineagePanel from './columnLineage/ColumnLineagePanel';
import { findClickedColumn, measureOffset } from './columnLineage/columnRows';
import { flashTarget } from './columnLineage/flashTarget';
import type { LineEnd } from './columnLineage/traceView';
import { useColumnLineage } from './columnLineage/useColumnLineage';
import ContextMenu, { type ContextMenuState } from './ContextMenu';
import DiffPanel, { DiffPanelContext, formatDefinition, type ComparedNames } from './DiffPanel';
import { getTableStats, type AppSettings, type TableStatsResult } from '../actions';
import type { DistributedEdgeStyle, InfluenceEdgeStyle, StylingConfig } from '../config';
import { lineStrokes } from './edges/lineStrokes';
import type { ColumnRef } from '../schema/columnLineage';
import type { ColumnFlow } from '../schema/columnTrace';
import { diffColors } from '../ui/diffColors';
import type {
	ComparisonStatus,
	ComparisonSummary as ComparisonSummaryData,
	EdgeStatus,
	FlowEdge,
} from '../canvas/comparison';
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { createPortal, flushSync } from 'react-dom';
import ComparisonSummary from './ComparisonSummary';
import SearchPanel, { SearchContext, type SearchContextValue } from './SearchPanel';
import { findMatches, sortByLineage, type NodePosition, type SearchMatches } from '../canvas/search';
import {
	assignHandles,
	layoutTables,
	routeEdges,
	type EdgeEnds,
	type EdgeRoute,
	type NodeBox,
	type NodeSize,
} from '../canvas/tableLayout';
import { findSatelliteAnchors } from '../canvas/satellites';
import { findSandboxObject, listSandboxTables, type SandboxSelection } from '../sandbox/selection';
import type { ActiveSandbox } from '../sandbox/useSandbox';

import {
	ReactFlow,
	ReactFlowProvider,
	Node,
	Edge,
	EdgeMarker,
	type DefaultEdgeOptions,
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

const edgeColors: Record<EdgeStatus, string> = {
	added: diffColors.added.strong,
	removed: diffColors.removed.strong,
	changed: diffColors.changed.strong,
	same: '#000',
};

const statsNodePrefix = 'stats:';

const statsNodeId = (tableId: string): string => `${statsNodePrefix}${tableId}`;

const queryNodePrefix = 'query:';

const queryNodeId = (tableId: string): string => `${queryNodePrefix}${tableId}`;

const tableOfNode = (nodeId: string): string => {
	const prefix: string | undefined = [statsNodePrefix, queryNodePrefix].find((prefix) => nodeId.startsWith(prefix));

	return prefix ? nodeId.slice(prefix.length) : nodeId;
};

const isSideNode = (node: Node | undefined): boolean => node?.type === 'ch-stats' || node?.type === 'ch-query';

const sideEdgeId = (nodeId: string): string => `side-edge:${nodeId}`;

const sideNodeGap = 40;

const statsNodeSize: BoxSize = { width: 260, height: 140 };

export type FlowCanvasProps = {
	tableNodes: TableNodeProps[];
	tableEdges: FlowEdge[];
	loadColumnFlow?: () => ColumnFlow;
	comparedNames?: ComparedNames;
	summary?: ComparisonSummaryData;
	sandboxSelection?: SandboxSelection | null;
	appSettings: AppSettings | null;
	dbConfigName: string | null;
};

export type FlowCanvasProviderProps = FlowCanvasProps & {
	summarySlot?: HTMLElement | null;
	sandbox?: ActiveSandbox | null;
	onSandboxOpen?: (start: string, selected?: string) => void;
	onSandboxSelect?: (table: string) => void;
	onLayoutReady: (dbConfigName: string) => void;
};

function findTablesWithStatus(tableNodes: TableNodeProps[], status: ComparisonStatus): SearchMatches {
	return {
		tables: new Set(tableNodes.filter((node) => node.table.diff?.status === status).map((node) => node.table.fullName)),
		columns: new Map(),
	};
}

function composeNodes(tableNodes: TableNodeProps[]): CustomNodeType[] {
	return tableNodes.map((node) => ({
		id: node.table.fullName,
		type: 'ch-table',
		data: node,
		style: { border: '0px solid #777' },
		position: { x: 0, y: 0 },
	}));
}

const FlowCanvas: React.FC<FlowCanvasProviderProps> = ({
	tableNodes,
	tableEdges,
	loadColumnFlow,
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
				tableEdges,
			),
		[tableNodes, tableEdges],
	);

	const routes = useMemo<EdgeRoute[]>(
		() =>
			routeEdges(
				tableNodes.map((node) => node.table.fullName),
				tableEdges,
				anchors,
			),
		[tableNodes, tableEdges, anchors],
	);

	const [initialNodes] = useState<CustomNodeType[]>(() => composeNodes(tableNodes));

	const calculateEdges = (boxes: Map<string, NodeBox>): Edge[] => {
		const styling: StylingConfig | undefined = appSettings?.stylingConfig;
		const ends: EdgeEnds[] = assignHandles(boxes, tableEdges, routes);

		return tableEdges.map(({ source, target, type, status }, index) => {
			const isDashed: boolean = type === 'join' && styling?.joinEdgeStyle === 'DASHED';
			const isDistributed: boolean = type === 'distributed';
			const color: string = edgeColors[status ?? 'same'];

			return {
				id: `edge-${index}`,
				type: 'ch-table',
				source,
				sourceHandle: handleId(source, 'source'),
				target,
				targetHandle: handleId(target, 'target'),
				data: ends[index],
				animated: false,
				style: {
					stroke: color,
					strokeDasharray: isDashed ? '6 4' : undefined,
					...(isDistributed && styling ? lineStrokes[styling.distributedEdgeStyle] : {}),
				},
				markerEnd: isDistributed ? undefined : { ...arrowMarker, color },
			};
		});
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

				const boxes = layoutTables(sizes, tableEdges, anchors);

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

	const shownTableNodes = useMemo<TableNodeProps[]>(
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

	const tablesByName = useMemo<ReadonlyMap<string, TableProps>>(
		() => new Map(tableNodes.map((node): [string, TableProps] => [node.table.fullName, node.table])),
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

		let isClosed = false;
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
	const [lockMode, setLockMode] = useState<LockMode>('edges');
	const locked: boolean = lockMode === 'all';

	const influenceStyle: InfluenceEdgeStyle = appSettings?.stylingConfig.influenceEdgeStyle ?? 'NONE';
	const distributedStyle: DistributedEdgeStyle = appSettings?.stylingConfig.distributedEdgeStyle ?? 'DOTTED';
	const {
		isActive: isPickingColumns,
		trace: columnTrace,
		canvasTrace,
		contextValue: columnLineageValue,
		open: openColumnLineage,
		close: closeColumnLineage,
	} = useColumnLineage(loadColumnFlow, influenceStyle !== 'NONE', sandboxStart);

	const shownEdges = useMemo<Edge[]>(() => {
		const lines = canvasTrace?.lines.filter(
			({ source, target }) => !lineage || (lineage.has(source.table) && lineage.has(target.table)),
		);

		const styles: ColumnLineStyles = { influence: influenceStyle, distributed: distributedStyle };

		return lines ? [...edges, ...toColumnEdges(lines, styles)] : edges;
	}, [edges, canvasTrace, lineage, influenceStyle, distributedStyle]);

	const clearSelection = useCallback((): void => {
		reactFlowInstance.setNodes((current) => current.map((node) => ({ ...node, selected: false })));
		reactFlowInstance.setEdges((current) => current.map((edge) => ({ ...edge, selected: false })));
	}, [reactFlowInstance]);

	const defaultEdgeOptions = useMemo<DefaultEdgeOptions>(
		() => ({ selectable: lockMode === 'none' && !isPickingColumns }),
		[lockMode, isPickingColumns],
	);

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
				tableEdges,
			),
		[matches, nodes, tableEdges],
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

	const centerOnTable = useCallback(
		(id: string, target?: LineEnd): void => {
			const node = reactFlowInstance.getNode(id);

			if (!node) {
				return;
			}

			const width: number = node.measured?.width ?? 250;
			const height: number = node.measured?.height ?? 100;

			const offset: number = target ? measureOffset(id, target.column, height) : height / 2;

			reactFlowInstance.setCenter(node.position.x + width / 2, node.position.y + offset, {
				zoom: Math.min(1, Math.max(reactFlowInstance.getZoom(), 0.7)),
				duration: 300,
			});
		},
		[reactFlowInstance],
	);

	const showLineageTarget = useCallback(
		(target: LineEnd): void => {
			centerOnTable(target.table, target);
			flashTarget(target);
		},
		[centerOnTable],
	);

	const nameOfTable = useCallback(
		(table: string): string => tablesByName.get(table)?.presentationName ?? table,
		[tablesByName],
	);

	const nodeIds: string = JSON.stringify(nodes.map(({ id }) => id));

	const isOnCanvas = useMemo<(table: string) => boolean>(() => {
		const existing: ReadonlySet<string> = new Set(JSON.parse(nodeIds) as string[]);

		return (table) => existing.has(table) && (!lineage || lineage.has(table));
	}, [nodeIds, lineage]);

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

		const ids = sortByLineage(nextMatches?.tables ?? [], positions, tableEdges);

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

			if (isPickingColumns && event.target !== searchInputRef.current) {
				closeColumnLineage();
			} else if (reactFlowInstance.getNodes().some((node) => node.selected)) {
				clearSelection();
			} else {
				closeSearch();
			}
		};

		window.addEventListener('keydown', onKeyDown, true);

		return () => window.removeEventListener('keydown', onKeyDown, true);
	}, [reactFlowInstance, closeSearch, clearSelection, isPickingColumns, closeColumnLineage]);

	useEffect(() => {
		if (!hasTables) {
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

			if (isPickingColumns) {
				return;
			}

			reactFlowInstance.setNodes((current) =>
				current.map((node) => ({ ...node, selected: node.style?.visibility !== 'hidden' })),
			);
		};

		window.addEventListener('keydown', onKeyDown);

		return () => window.removeEventListener('keydown', onKeyDown);
	}, [reactFlowInstance, hasTables, isPickingColumns]);

	const [menu, setMenu] = useState<ContextMenuState | null>(null);

	const [diffTableId, setDiffTableId] = useState<string | null>(null);
	const diffTable: TableProps | undefined = tableNodes.find((node) => node.table.fullName === diffTableId)?.table;

	const statsTableIds = useMemo<ReadonlySet<string>>(
		() => new Set(tableNodes.filter((node) => node.table.hasStats).map((node) => node.table.fullName)),
		[tableNodes],
	);

	const queryTableIds = useMemo<ReadonlySet<string>>(
		() => new Set(tableNodes.filter((node) => node.table.createCommand).map((node) => node.table.fullName)),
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
				column: nodeId === null ? null : findClickedColumn(event.target as Element, nodeId),
				statsOfTableId:
					nodeId != null && reactFlowInstance.getNode(nodeId)?.type === 'ch-stats'
						? nodeId.slice(statsNodePrefix.length)
						: null,
				selectedStatsOf: reactFlowInstance
					.getNodes()
					.filter((node) => node.selected && node.type === 'ch-stats')
					.map((node) => node.id.slice(statsNodePrefix.length)),
				sideNodeId: nodeId != null && isSideNode(reactFlowInstance.getNode(nodeId)) ? nodeId : null,
				selectedSideNodes: reactFlowInstance
					.getNodes()
					.filter((node) => node.selected && isSideNode(node))
					.map((node) => node.id),
				selectedIds: reactFlowInstance
					.getNodes()
					.filter((node) => node.selected)
					.map((node) => node.id),
				statsTableIds,
				queryTableIds,
				sandboxTableIds,
				hasColumnLineage: loadColumnFlow !== undefined,
				isColumnLineageActive: isPickingColumns,
				hasTracedColumn: canvasTrace !== null,
				lockMode,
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

	const findStatsTable = (tableId: string): TableProps | undefined =>
		tableNodes.find((node) => node.table.fullName === tableId && node.table.hasStats)?.table;

	const removeSideNodesOfDeletedTables = (deleted: Node[]): void => {
		const orphans: { id: string }[] = deleted
			.filter((node) => node.type === 'ch-table')
			.flatMap((node) => [{ id: statsNodeId(node.id) }, { id: queryNodeId(node.id) }])
			.filter((orphan) => reactFlowInstance.getNode(orphan.id));

		if (orphans.length > 0) {
			reactFlowInstance.deleteElements({ nodes: orphans });
		}
	};

	const addSideNode = (
		tableNode: Node,
		node: Pick<StatsNode, 'id' | 'type' | 'data'> | Pick<QueryNode, 'id' | 'type' | 'data'>,
		size: BoxSize,
		placed: EdgeBox[] = [],
	): void => {
		const toBox = ({ position, measured }: Node): EdgeBox => ({
			x: position.x,
			y: position.y,
			width: measured?.width ?? 250,
			height: measured?.height ?? 100,
		});

		const obstacles: EdgeBox[] = [...reactFlowInstance.getNodes().map(toBox), ...placed];
		const position: EdgePoint = findFreeSpot(toBox(tableNode), size, obstacles, sideNodeGap);

		placed.push({ ...position, ...size });

		reactFlowInstance.addNodes({ ...node, position });

		reactFlowInstance.addEdges({
			id: sideEdgeId(node.id),
			type: 'ch-side',
			source: tableNode.id,
			sourceHandle: sideHandleId(tableNode.id),
			target: node.id,
			targetHandle: sideInputHandleId,
			style: sideEdgeStyle,
			selectable: false,
			focusable: false,
		});
	};

	const showCreateQuery = async (tableId: string): Promise<void> => {
		const table: TableProps | undefined = tablesByName.get(tableId);
		const sql: string | null = table ? await formatDefinition(table.createCommand) : null;
		const tableNode = reactFlowInstance.getNode(tableId);
		const id: string = queryNodeId(tableId);

		if (!table || !sql || !tableNode || reactFlowInstance.getNode(id)) {
			return;
		}

		addSideNode(
			tableNode,
			{ id, type: 'ch-query', data: { title: `create query: ${table.presentationName}`, sql } },
			estimateQuerySize(sql),
		);
	};

	const showStats = (tableId: string, placed: EdgeBox[]): void => {
		const table = findStatsTable(tableId);
		const tableNode = reactFlowInstance.getNode(tableId);

		if (!dbConfigName || !table || !tableNode) {
			return;
		}

		const id: string = statsNodeId(tableId);
		const loading: StatsNodeData = {
			title: `stats: ${table.presentationName}`,
			status: 'loading',
			lines: [],
			error: null,
		};

		if (reactFlowInstance.getNode(id)) {
			reactFlowInstance.updateNodeData(id, loading);
		} else {
			addSideNode(tableNode, { id, type: 'ch-stats', data: loading }, statsNodeSize, placed);
		}

		const update = (data: Partial<StatsNodeData>): void => {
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

	const exportFlow = async (format: ExportFormat, nodeIds?: string[], withLegend = false): Promise<void> => {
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
							.filter((edge) => !canvasTrace || edge.type === 'ch-column')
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
						withLegend,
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

	const selectInSandbox = (table: string): void => {
		selectOnCanvas(table);
		onSandboxSelect?.(table);
	};

	const pickColumn = (column: ColumnRef | null): void => {
		openColumnLineage(column);

		if (!sandbox) {
			clearSelection();
		} else if (column) {
			selectInSandbox(column.table);
		}
	};

	const clickNode = (event: MouseEvent, node: Node): void => {
		if (isPickingColumns) {
			const isButton: boolean = event.target instanceof Element && event.target.closest('button') !== null;
			const column: ColumnRef | null = isButton ? null : findClickedColumn(event.target, node.id);

			if (column) {
				pickColumn(column);
			}
		} else if (sandbox && node.type === 'ch-table') {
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
		setLockMode: (mode) => {
			if (mode !== 'none') {
				reactFlowInstance.setEdges((current) => current.map((edge) => ({ ...edge, selected: false })));
			}

			setLockMode(mode);
		},
		showCreateQuery,
		closeSideNodes: (nodeIds) => reactFlowInstance.deleteElements({ nodes: nodeIds.map((id) => ({ id })) }),
		exportDiagram: (format, nodeIds) => {
			exportFlow(format, nodeIds ?? listShownNodes()?.map((node) => node.id));
		},
		exportColumnLineage: (format, withLegend) => {
			const tracedNodes: Node[] = reactFlowInstance
				.getNodes()
				.filter((node) => canvasTrace?.tables.has(node.id) && isShown(node.id));

			exportFlow(
				format,
				tracedNodes.map((node) => node.id),
				withLegend,
			);
		},
		openSandbox: (tableId) => onSandboxOpen?.(tableId),
		openColumnLineage: pickColumn,
	};

	return appSettings ? (
		<SearchContext.Provider value={searchContextValue}>
			<DiffPanelContext.Provider value={comparedNames ? setDiffTableId : null}>
				<FadedTablesContext.Provider value={fadedTables}>
					<ColumnLineageContext.Provider value={columnLineageValue}>
						<div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
							<div style={{ flex: 1, minHeight: 0 }}>
								<ReactFlow
									id="clickhouse-dag-flow"
									className={[
										'ch-show-selection',
										isPickingColumns && 'ch-column-picking',
										canvasTrace && 'ch-column-tracing',
									]
										.filter(Boolean)
										.join(' ')}
									multiSelectionKeyCode={multiSelectionKeys}
									style={{ background: appSettings.canvasConfig.backgroundColor }}
									nodes={nodes}
									edges={shownEdges}
									onNodesChange={onNodesChange}
									onEdgesChange={onEdgesChange}
									nodeTypes={nodeTypes}
									edgeTypes={edgeTypes}
									onNodeClick={clickNode}
									deleteKeyCode={sandbox || locked ? null : 'Backspace'}
									onNodeContextMenu={openNodeMenu}
									onSelectionContextMenu={openSelectionMenu}
									onPaneContextMenu={(event) => openMenu(event, null)}
									onNodesDelete={removeSideNodesOfDeletedTables}
									minZoom={0.1}
									maxZoom={1}
									proOptions={{ hideAttribution: true }}
									snapGrid={[appSettings.canvasConfig.gridSize, appSettings!.canvasConfig.gridSize]}
									snapToGrid={appSettings.canvasConfig.snapToGrid}
									elementsSelectable={!isPickingColumns}
									nodesDraggable={!locked}
									nodesConnectable={!locked}
									defaultEdgeOptions={defaultEdgeOptions}
								>
									{isExporting && (
										<Panel position="bottom-left" export-hide="true">
											<Stack direction="row" spacing={1} sx={{ alignItems: 'center', fontSize: 13, color: '#000' }}>
												<CircularProgress size={14} color="inherit" aria-label="Exporting" />
												<span>Exporting…</span>
											</Stack>
										</Panel>
									)}

									{(searchOpen || isPickingColumns) && (
										<Panel
											position="top-right"
											export-hide="true"
											style={{
												display: 'flex',
												flexDirection: 'column',
												alignItems: 'flex-end',
												gap: 8,
												maxHeight: 'calc(100% - 30px)',
											}}
										>
											{searchOpen && (
												<SearchPanel
													query={searchQuery}
													onQueryChange={changeSearchQuery}
													matchCount={matchIds.length}
													activeIndex={activeMatchIndex}
													onNext={() => stepMatch(1)}
													onPrevious={() => stepMatch(-1)}
													onClose={closeSearch}
													inputRef={searchInputRef}
												/>
											)}
											{isPickingColumns && (
												<ColumnLineagePanel
													trace={columnTrace}
													nameOf={nameOfTable}
													isOnCanvas={isOnCanvas}
													onShow={showLineageTarget}
													onClose={closeColumnLineage}
												/>
											)}
										</Panel>
									)}
								</ReactFlow>
							</div>

							{sandbox && sandboxSelection && dbConfigName && (
								<SandboxPanel
									configName={dbConfigName}
									allowsRealData={appSettings.sandboxAllowsRealData}
									maxRows={appSettings.sandboxMaxRows}
									sandbox={sandbox}
									selection={sandboxSelection}
									tables={tablesByName}
									pickedColumn={columnTrace?.start ?? null}
									onSelect={selectInSandbox}
									onReopen={() => onSandboxOpen?.(sandbox.start, sandbox.selected)}
								/>
							)}
						</div>
					</ColumnLineageContext.Provider>
				</FadedTablesContext.Provider>
			</DiffPanelContext.Provider>

			{comparedNames && diffTable?.diff?.definitions && (
				<DiffPanel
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

			<ContextMenu state={menu} actions={flowMenuActions} handlers={menuHandlers} onClose={() => setMenu(null)} />
		</SearchContext.Provider>
	) : (
		<></>
	);
};

const FlowCanvasProvider: React.FC<FlowCanvasProviderProps> = (props) => {
	return (
		<ReactFlowProvider>
			<FlowCanvas {...props} />
		</ReactFlowProvider>
	);
};

export default FlowCanvasProvider;
