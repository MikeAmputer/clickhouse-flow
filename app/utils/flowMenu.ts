import type { SvgIconComponent } from '@mui/icons-material';
import BarChartIcon from '@mui/icons-material/BarChart';
import PrintIcon from '@mui/icons-material/Print';

export type ExportFormat = 'PDF' | 'SVG';

export type MenuContext = {
	tableId: string | null;
	selectedIds: readonly string[];
	statsTableIds: ReadonlySet<string>;
	exportFormat: ExportFormat;
};

export type MenuHandlers = {
	showStats: (tableIds: string[]) => void;
	exportDiagram: (nodeIds?: string[]) => void;
};

export type MenuAction = {
	id: string;
	group: string;
	icon: SvgIconComponent;
	label: (context: MenuContext) => string;
	visibleWhen?: (context: MenuContext) => boolean;
	enabledWhen?: (context: MenuContext) => boolean;
	run: (context: MenuContext, handlers: MenuHandlers) => void;
};

export type MenuItemModel = {
	id: string;
	group: string;
	icon: SvgIconComponent;
	label: string;
	enabled: boolean;
	run: () => void;
};

const clickedStatsTables = (context: MenuContext): string[] =>
	context.tableId != null && context.statsTableIds.has(context.tableId) ? [context.tableId] : [];

const selectedStatsTables = (context: MenuContext): string[] =>
	context.selectedIds.filter((id) => context.statsTableIds.has(id));

const hasSelection = (context: MenuContext): boolean => context.selectedIds.length > 0;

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
		visibleWhen: (context) => context.tableId != null && context.selectedIds.length > 1,
		enabledWhen: (context) => selectedStatsTables(context).length > 0,
		run: (context, handlers) => handlers.showStats(selectedStatsTables(context)),
	},
	{
		id: 'export',
		group: 'export',
		icon: PrintIcon,
		label: (context) => `Export to ${context.exportFormat}`,
		visibleWhen: (context) => context.tableId == null,
		run: (_, handlers) => handlers.exportDiagram(),
	},
	{
		id: 'export-selected',
		group: 'export',
		icon: PrintIcon,
		label: (context) => `Export selected to ${context.exportFormat}`,
		visibleWhen: hasSelection,
		run: (context, handlers) => handlers.exportDiagram([...context.selectedIds]),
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
			run: () => action.run(context, handlers),
		}));
}
