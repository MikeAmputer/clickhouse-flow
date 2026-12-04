import { ChTableNodeProps } from './ChTableNode';
import { nodeTypes, type CustomNodeType } from '../nodes';
import { exportReactFlow } from '../utils/export';
import { type AppSettings } from '../actions';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dagre from '@dagrejs/dagre';
import ChSearch, { SearchContext, type SearchContextValue } from './ChSearch';
import { findMatches, sortByLineage, type NodePosition, type SearchMatches } from '../utils/search';

import {
	ReactFlow,
	ReactFlowProvider,
	Node,
	Edge,
	useNodesState,
	useEdgesState,
	useReactFlow,
	Controls,
	ControlButton,
	Panel,
	useNodesInitialized,
	MarkerType,
} from '@xyflow/react';

import '@xyflow/react/dist/style.css';

import PrintIcon from '@mui/icons-material/Print';

const multiSelectionKeys: string[] = ['Shift', 'Meta', 'Control'];

export type ChFlowProps = {
	tableNodes: ChTableNodeProps[];
	transitions: [source: string, target: string][];
	dashedTransitions: [source: string, target: string][];
	appSettings: AppSettings | null;
	dbConfigName: string | null;
};

const ChFlow: React.FC<ChFlowProps> = ({ tableNodes, transitions, dashedTransitions, appSettings, dbConfigName }) => {
	const calculateTableConnections = (tableName: string) => {
		const inTables = transitions.filter(([_, target]) => target === tableName).length;
		const outTables = transitions.filter(([source, _]) => source === tableName).length;
		return { inTables, outTables };
	};

	const nodeArray = tableNodes.map((node, index) => {
		const { inTables, outTables } = calculateTableConnections(node.table.fullName);

		return {
			id: node.table.fullName,
			type: 'ch-table',
			data: { ...node, inTables, outTables },
			style: { border: '0px solid #777' },
			position: { x: 0, y: 0 },
		};
	}) satisfies Node[];

	const calculateEdges = (transitions: [source: string, target: string][]): Edge[] => {
		const sourceIndexMap: Record<string, number> = {};
		const targetIndexMap: Record<string, number> = {};
		const dashedKeys: Set<string> = new Set(dashedTransitions.map((transition) => JSON.stringify(transition)));

		return transitions.map(([source, target], index) => {
			const sourceIndex = sourceIndexMap[source] || 0;
			sourceIndexMap[source] = sourceIndex + 1;

			const targetIndex = targetIndexMap[target] || 0;
			targetIndexMap[target] = targetIndex + 1;

			return {
				id: `edge-${index}`,
				source,
				sourceHandle: `${source}-out-${sourceIndex}`,
				target,
				targetHandle: `${target}-in-${targetIndex}`,
				animated: false,
				style: {
					stroke: '#000',
					strokeDasharray: dashedKeys.has(JSON.stringify([source, target])) ? '6 4' : undefined,
				},
				markerEnd: {
					type: MarkerType.ArrowClosed,
					width: 25,
					height: 25,
					color: '#000',
				},
			};
		});
	};

	const [nodes, , onNodesChange] = useNodesState<CustomNodeType>(nodeArray);
	const [edges, , onEdgesChange] = useEdgesState<Edge>([]);

	const reactFlowInstance = useReactFlow();
	const nodesInitialized = useNodesInitialized({ includeHiddenNodes: false });

	useEffect(
		() => {
			if (nodesInitialized) {
				const flowNodes = reactFlowInstance.getNodes();

				const dag = new dagre.graphlib.Graph({ directed: true });
				dag.setGraph({ rankdir: 'LR', align: 'UL', nodesep: 80, ranksep: 80 });
				dag.setDefaultEdgeLabel(() => {
					return {};
				});

				flowNodes.forEach((node) => {
					const bounds = reactFlowInstance.getNodesBounds([node]);
					dag.setNode(node.id, { width: bounds.width, height: bounds.height });
				});

				transitions.forEach((edge) => {
					dag.setEdge(edge[0], edge[1]);
				});

				dagre.layout(dag);

				const transitionPriorities: Record<string, number> = {};

				dag.nodes().forEach((name) => {
					const dagNode = dag.node(name);

					const x = dagNode.x - dagNode.width / 2;
					const y = dagNode.y - dagNode.height / 2;

					reactFlowInstance.updateNode(name, { position: { x, y } });

					transitionPriorities[name] = y;
				});

				const orderedTransitions = transitions.toSorted(
					(a, b) => transitionPriorities[a[1]] - transitionPriorities[b[1]],
				);

				reactFlowInstance.setEdges(calculateEdges(orderedTransitions));

				if (appSettings?.canvasConfig.autoFitView) {
					reactFlowInstance.fitView();
				}
			}
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[nodesInitialized],
	);

	const [controlsVisible, setControlsVisible] = useState(true);

	const [searchOpen, setSearchOpen] = useState<boolean>(false);
	const [searchQuery, setSearchQuery] = useState<string>('');
	const [activeMatchIndex, setActiveMatchIndex] = useState<number>(0);
	const [searchSuspended, setSearchSuspended] = useState<boolean>(false);
	const searchInputRef = useRef<HTMLInputElement>(null);

	const hasTables: boolean = tableNodes.length > 0;
	const hasSettings: boolean = appSettings != null;

	const matches = useMemo<SearchMatches | null>(
		() =>
			findMatches(
				tableNodes.map((node) => node.table),
				searchQuery,
			),
		[tableNodes, searchQuery],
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
		setActiveMatchIndex(0);
	}, []);

	const changeSearchQuery = (query: string): void => {
		const nextMatches: SearchMatches | null = findMatches(
			tableNodes.map((node) => node.table),
			query,
		);

		const positions: Map<string, NodePosition> = new Map(
			reactFlowInstance.getNodes().map((node): [string, NodePosition] => [node.id, node.position]),
		);

		const ids = sortByLineage(nextMatches?.tables ?? [], positions, transitions);

		setSearchQuery(query);
		setActiveMatchIndex(0);

		if (ids.length > 0) {
			centerOnTable(ids[0]);
		}
	};

	const stepMatch = (delta: number): void => {
		if (matchIds.length === 0) {
			return;
		}

		const next: number = (activeMatchIndex + delta + matchIds.length) % matchIds.length;

		setActiveMatchIndex(next);
		centerOnTable(matchIds[next]);
	};

	useEffect(() => {
		if (!hasSettings || !hasTables) {
			return;
		}

		const onKeyDown = (event: KeyboardEvent): void => {
			if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
				event.preventDefault();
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
			if (event.key !== 'Escape' || (event.target instanceof Element && event.target.closest('.MuiModal-root'))) {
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

	const exportFlow = async () => {
		if (!dbConfigName || !appSettings) {
			return;
		}

		const padding = appSettings.exportConfig.padding;

		const bounds = reactFlowInstance.getNodesBounds(nodes);
		const initialViewport = reactFlowInstance.getViewport();
		initialViewport.x += bounds.x * initialViewport.zoom;
		initialViewport.y += bounds.y * initialViewport.zoom;

		await reactFlowInstance.setViewport({
			x: padding,
			y: padding,
			zoom: 1,
		});

		nodes.forEach((node) => {
			reactFlowInstance.updateNode(node.id, {
				position: {
					x: node.position.x - bounds.x,
					y: node.position.y - bounds.y,
				},
			});
		});

		setControlsVisible(false);
		setSearchSuspended(true);
		await new Promise(requestAnimationFrame);

		await exportReactFlow(
			bounds.width + padding * 2,
			bounds.height + padding * 2,
			dbConfigName,
			appSettings.exportConfig.format,
		);

		setControlsVisible(true);
		setSearchSuspended(false);

		await reactFlowInstance.setViewport(initialViewport);
	};

	return appSettings ? (
		<SearchContext.Provider value={searchContextValue}>
			<ReactFlow
				id="clickhouse-dag-flow"
				className={controlsVisible ? 'ch-show-selection' : undefined}
				multiSelectionKeyCode={multiSelectionKeys}
				style={{ background: appSettings.canvasConfig.backgroundColor }}
				nodes={nodes}
				edges={edges}
				onNodesChange={onNodesChange}
				onEdgesChange={onEdgesChange}
				nodeTypes={nodeTypes}
				minZoom={0.1}
				maxZoom={1}
				proOptions={{ hideAttribution: true }}
				snapGrid={[appSettings.canvasConfig.gridSize, appSettings!.canvasConfig.gridSize]}
				snapToGrid={appSettings.canvasConfig.snapToGrid}
			>
				{controlsVisible && (
					<Controls style={{ color: '#000' }}>
						<ControlButton onClick={exportFlow} title="export">
							<PrintIcon />
						</ControlButton>
					</Controls>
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
		</SearchContext.Provider>
	) : (
		<></>
	);
};

const ChFlowProvider: React.FC<ChFlowProps> = (props) => {
	return (
		<ReactFlowProvider>
			<ChFlow {...props} />
		</ReactFlowProvider>
	);
};

export default ChFlowProvider;
