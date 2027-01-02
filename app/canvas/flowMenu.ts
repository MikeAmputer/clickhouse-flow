import type { SvgIconComponent } from '@mui/icons-material';
import AccountTreeOutlinedIcon from '@mui/icons-material/AccountTreeOutlined';
import BarChartIcon from '@mui/icons-material/BarChart';
import CloseIcon from '@mui/icons-material/Close';
import CodeIcon from '@mui/icons-material/Code';
import FitScreenIcon from '@mui/icons-material/FitScreen';
import HandymanOutlinedIcon from '@mui/icons-material/HandymanOutlined';
import LockIcon from '@mui/icons-material/Lock';
import PrintIcon from '@mui/icons-material/Print';
import RefreshIcon from '@mui/icons-material/Refresh';
import ScienceOutlinedIcon from '@mui/icons-material/ScienceOutlined';
import type { ColumnRef } from '../schema/columnLineage';

export type ExportFormat = 'PDF' | 'SVG';

export const exportFormats: readonly ExportFormat[] = ['PDF', 'SVG'];

export type LockMode = 'none' | 'edges' | 'all';

export type MenuContext = {
	nodeId: string | null;
	tableId: string | null;
	column: ColumnRef | null;
	statsOfTableId: string | null;
	selectedStatsOf: readonly string[];
	sideNodeId: string | null;
	selectedSideNodes: readonly string[];
	lockMode: LockMode;
	selectedIds: readonly string[];
	statsTableIds: ReadonlySet<string>;
	queryTableIds: ReadonlySet<string>;
	sandboxTableIds: ReadonlySet<string> | null;
	hasColumnLineage: boolean;
	isColumnLineageActive: boolean;
	hasTracedColumn: boolean;
};

export type MenuHandlers = {
	showStats: (tableIds: string[]) => void;
	showCreateQuery: (tableId: string) => void;
	closeSideNodes: (nodeIds: string[]) => void;
	fitView: () => void;
	setLockMode: (mode: LockMode) => void;
	exportDiagram: (format: ExportFormat, nodeIds?: string[]) => void;
	exportColumnLineage: (format: ExportFormat, withLegend: boolean) => void;
	openSandbox: (tableId: string) => void;
	openColumnLineage: (column: ColumnRef | null) => void;
};

export type MenuChoice = {
	id: string;
	label: string;
	selectedWhen?: (context: MenuContext) => boolean;
	run: (context: MenuContext, handlers: MenuHandlers) => void;
};

export type MenuAction = {
	id: string;
	group: string;
	icon: SvgIconComponent;
	label: (context: MenuContext) => string;
	visibleWhen?: (context: MenuContext) => boolean;
	enabledWhen?: (context: MenuContext) => boolean;
} & (
	| { run: (context: MenuContext, handlers: MenuHandlers) => void; choices?: never }
	| { choices: readonly MenuChoice[]; run?: never }
);

export type MenuChoiceModel = {
	id: string;
	label: string;
	selected: boolean | null;
	run: () => void;
};

export type MenuItemModel = {
	id: string;
	group: string;
	icon: SvgIconComponent;
	label: string;
	enabled: boolean;
	choices: MenuChoiceModel[] | null;
	run: () => void;
};

const clickedStatsTables = (context: MenuContext): string[] =>
	context.tableId != null && context.statsTableIds.has(context.tableId) ? [context.tableId] : [];

const selectedStatsTables = (context: MenuContext): string[] =>
	context.selectedIds.filter((id) => context.statsTableIds.has(id));

const clickedStatsNode = (context: MenuContext): string[] =>
	context.statsOfTableId != null ? [context.statsOfTableId] : [];

const clickedIsSelected = (context: MenuContext): boolean =>
	context.nodeId != null && context.selectedIds.includes(context.nodeId);

const inMultiSelection = (context: MenuContext): boolean =>
	clickedIsSelected(context) && context.selectedIds.length > 1;

const selectionIsTarget = (context: MenuContext): boolean =>
	context.selectedIds.length > 0 && (context.nodeId == null || clickedIsSelected(context));

const exportChoices = (
	run: (format: ExportFormat, context: MenuContext, handlers: MenuHandlers) => void,
): MenuChoice[] =>
	exportFormats.map((format): MenuChoice => ({
		id: format,
		label: format,
		run: (context, handlers) => run(format, context, handlers),
	}));

const legendExportChoices: MenuChoice[] = exportFormats.map((format): MenuChoice => ({
	id: `${format}-with-legend`,
	label: `${format} with legend`,
	run: (_, handlers) => handlers.exportColumnLineage(format, true),
}));

const lockChoice = (mode: LockMode, label: string): MenuChoice => ({
	id: mode,
	label,
	selectedWhen: (context) => context.lockMode === mode,
	run: (_, handlers) => handlers.setLockMode(mode),
});

export const flowMenuActions: MenuAction[] = [
	{
		id: 'show-stats',
		group: 'stats',
		icon: BarChartIcon,
		label: () => 'Show stats',
		visibleWhen: (context) => context.tableId != null,
		enabledWhen: (context) => clickedStatsTables(context).length > 0,
		run: (context, handlers) => handlers.showStats(clickedStatsTables(context)),
	},
	{
		id: 'show-stats-selected',
		group: 'stats',
		icon: BarChartIcon,
		label: () => 'Show stats for selected',
		visibleWhen: (context) =>
			inMultiSelection(context) && context.selectedIds.length > context.selectedSideNodes.length,
		enabledWhen: (context) => selectedStatsTables(context).length > 0,
		run: (context, handlers) => handlers.showStats(selectedStatsTables(context)),
	},
	{
		id: 'reload-stats',
		group: 'stats',
		icon: RefreshIcon,
		label: () => 'Reload stats',
		visibleWhen: (context) => context.statsOfTableId != null && !inMultiSelection(context),
		run: (context, handlers) => handlers.showStats(clickedStatsNode(context)),
	},
	{
		id: 'reload-stats-selected',
		group: 'stats',
		icon: RefreshIcon,
		label: () => 'Reload selected',
		visibleWhen: (context) => context.statsOfTableId != null && inMultiSelection(context),
		run: (context, handlers) => handlers.showStats([...context.selectedStatsOf]),
	},
	{
		id: 'show-create-query',
		group: 'stats',
		icon: CodeIcon,
		label: () => 'Show create query',
		visibleWhen: (context) => context.tableId != null,
		enabledWhen: (context) => context.tableId != null && context.queryTableIds.has(context.tableId),
		run: (context, handlers) => {
			if (context.tableId != null) {
				handlers.showCreateQuery(context.tableId);
			}
		},
	},
	{
		id: 'export',
		group: 'export',
		icon: PrintIcon,
		label: () => 'Export as',
		visibleWhen: (context) => context.nodeId == null && !context.isColumnLineageActive,
		choices: exportChoices((format, _, handlers) => handlers.exportDiagram(format)),
	},
	{
		id: 'export-selected',
		group: 'export',
		icon: PrintIcon,
		label: () => 'Export selected as',
		visibleWhen: (context) => selectionIsTarget(context) && !context.isColumnLineageActive,
		choices: exportChoices((format, context, handlers) => handlers.exportDiagram(format, [...context.selectedIds])),
	},
	{
		id: 'export-column-lineage',
		group: 'export',
		icon: PrintIcon,
		label: () => 'Export column lineage as',
		visibleWhen: (context) => context.isColumnLineageActive,
		enabledWhen: (context) => context.hasTracedColumn,
		choices: [
			...exportChoices((format, _, handlers) => handlers.exportColumnLineage(format, false)),
			...legendExportChoices,
		],
	},
	{
		id: 'show-column-lineage',
		group: 'column-lineage',
		icon: AccountTreeOutlinedIcon,
		label: () => 'Show column lineage',
		visibleWhen: (context) => context.column != null && context.hasColumnLineage,
		run: (context, handlers) => handlers.openColumnLineage(context.column),
	},
	{
		id: 'open-sandbox',
		group: 'sandbox',
		icon: ScienceOutlinedIcon,
		label: () => 'Open in sandbox',
		visibleWhen: (context) => context.tableId != null && context.sandboxTableIds != null,
		enabledWhen: (context) => context.tableId != null && context.sandboxTableIds?.has(context.tableId) === true,
		run: (context, handlers) => {
			if (context.tableId != null) {
				handlers.openSandbox(context.tableId);
			}
		},
	},
	{
		id: 'tools',
		group: 'tools',
		icon: HandymanOutlinedIcon,
		label: () => 'Tools',
		visibleWhen: (context) => context.nodeId == null && context.hasColumnLineage,
		choices: [
			{ id: 'column-lineage', label: 'Column lineage', run: (_, handlers) => handlers.openColumnLineage(null) },
		],
	},
	{
		id: 'fit-view',
		group: 'view',
		icon: FitScreenIcon,
		label: () => 'Fit view',
		visibleWhen: (context) => context.nodeId == null,
		run: (_, handlers) => handlers.fitView(),
	},
	{
		id: 'lock',
		group: 'view',
		icon: LockIcon,
		label: () => 'Lock',
		visibleWhen: (context) => context.nodeId == null,
		choices: [lockChoice('none', 'Nothing'), lockChoice('edges', 'Edges'), lockChoice('all', 'Everything')],
	},
	{
		id: 'close-side-node',
		group: 'close',
		icon: CloseIcon,
		label: () => 'Close',
		visibleWhen: (context) => context.sideNodeId != null && !inMultiSelection(context),
		run: (context, handlers) => {
			if (context.sideNodeId != null) {
				handlers.closeSideNodes([context.sideNodeId]);
			}
		},
	},
	{
		id: 'close-side-nodes-selected',
		group: 'close',
		icon: CloseIcon,
		label: () => 'Close selected',
		visibleWhen: (context) => context.sideNodeId != null && inMultiSelection(context),
		run: (context, handlers) => handlers.closeSideNodes([...context.selectedSideNodes]),
	},
];

export function resolveMenu(
	actions: readonly MenuAction[],
	context: MenuContext,
	handlers: MenuHandlers,
): MenuItemModel[] {
	return actions
		.filter((action) => action.visibleWhen?.(context) ?? true)
		.map((action): MenuItemModel => ({
			id: action.id,
			group: action.group,
			icon: action.icon,
			label: action.label(context),
			enabled: action.enabledWhen?.(context) ?? true,
			choices:
				action.choices?.map((choice): MenuChoiceModel => ({
					id: choice.id,
					label: choice.label,
					selected: choice.selectedWhen?.(context) ?? null,
					run: () => choice.run(context, handlers),
				})) ?? null,
			run: () => action.run?.(context, handlers),
		}));
}
