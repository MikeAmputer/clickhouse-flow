import React, { memo, useContext, useRef } from 'react';
import { ButtonBase, IconButton, Paper } from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import type { ColumnRef } from '@/app/schema/columnLineage';
import {
	listExplanations,
	summarizeUncertain,
	type ExplainedTable,
	type GapSummary,
	type InfluenceSummary,
	type UncertainSummary,
} from '@/app/schema/columnSummary';
import { keyOfColumn, type ColumnPath, type ColumnTrace, type TraceDirection } from '@/app/schema/columnTrace';
import { menuHighlightColor, menuSelectedColor } from '@/app/ui/menuColors';
import { influenceTextColor, markColor, rowColors } from './colors';
import ExpressionText, { OriginText } from './ExpressionText';
import { HoveredColumnContext, HoveredColumnProvider, type HoveredColumnContextValue } from './HoveredColumn';
import PanelSearchField from './PanelSearchField';
import PanelSection from './PanelSection';
import TransformMark from './TransformMark';
import {
	countColumns,
	describeInfluence,
	describeStep,
	findOrigin,
	listInfluences,
	listSteps,
	splitCondition,
	traceDirections,
	type ColumnOrigin,
	type LineEnd,
	type TraceStep,
} from './traceView';
import { usePanelSearch, type PanelSearch } from './usePanelSearch';

export type ColumnLineagePanelProps = {
	trace: ColumnTrace | null;
	nameOf: (table: string) => string;
	isOnCanvas: (table: string) => boolean;
	onShow: (target: LineEnd) => void;
	onClose: () => void;
};

type TableProps = Pick<ColumnLineagePanelProps, 'nameOf' | 'isOnCanvas' | 'onShow'>;

type RowButtonProps = Pick<TableProps, 'isOnCanvas' | 'onShow'> & {
	target: LineEnd;
	paddingLeft?: number;
	isHighlighted?: boolean;
	onHover?: (isHovered: boolean) => void;
	children: React.ReactNode;
};

type ColumnButtonProps = TableProps & {
	column: ColumnRef;
	target?: LineEnd;
	depth?: number;
	openLevels?: readonly number[];
	isStep?: boolean;
	children?: React.ReactNode;
};

type ExpressionProps = {
	origin: ColumnOrigin | null;
	hasNext?: boolean;
};

type PathSectionProps = TableProps & {
	trace: ColumnTrace;
	direction: TraceDirection;
};

type ExplanationSectionProps = Pick<ColumnLineagePanelProps, 'nameOf'> & {
	trace: ColumnTrace;
};

type UncertainSectionProps = TableProps & {
	trace: ColumnTrace;
};

type TraceContentProps = Omit<ColumnLineagePanelProps, 'trace'> & {
	trace: ColumnTrace;
};

type SectionText = {
	title: string;
	hint: string;
};

const stepPadding = 8;
const stepIndent = 16;
const levelLineOffset = 5;
const branchTop = 12;
const branchWidth = 9;

const pathTexts: Record<TraceDirection, SectionText> = {
	upstream: {
		title: 'Made from',
		hint: 'Columns whose values end up in the picked column, or choose the value that it gets',
	},
	downstream: {
		title: 'Used in',
		hint: 'Columns that get their value from the picked column, or whose value it chooses',
	},
};

const influenceTexts: Record<TraceDirection, SectionText> = {
	upstream: {
		title: 'Rows affected by',
		hint: 'Columns that filter, join, multiply, group or sort the rows that the value comes from',
	},
	downstream: {
		title: 'Affects rows of',
		hint: 'Tables whose rows are filtered, joined, multiplied, grouped or sorted by the picked column or by a column made from it',
	},
};

const emptyTexts: Record<TraceDirection, string> = {
	upstream: 'No known sources, but see Uncertain below',
	downstream: 'No known uses, but see Uncertain below',
};

const plainRowStyle: React.CSSProperties = { padding: `2px 12px 2px ${stepPadding}px`, overflowWrap: 'anywhere' };

const groupTitleStyle: React.CSSProperties = {
	padding: `2px 12px 0 ${stepPadding}px`,
	color: 'rgba(0, 0, 0, 0.6)',
	fontSize: 12,
};

const codeStyle: React.CSSProperties = {
	marginTop: 2,
	padding: '2px 6px',
	borderRadius: 3,
	backgroundColor: 'rgba(0, 0, 0, 0.06)',
	color: '#333',
	fontFamily: 'var(--font-jb-mono-regular), monospace',
	fontSize: 11.5,
	lineHeight: '17px',
	overflowWrap: 'anywhere',
};

const noteStyle: React.CSSProperties = {
	position: 'relative',
	paddingLeft: stepIndent,
	color: '#777',
	fontSize: 12,
	lineHeight: '17px',
};

const levelLineStyle: React.CSSProperties = { position: 'absolute', width: 1, backgroundColor: '#b3b3b3' };

const leftOfLevel = (level: number): number => stepPadding + level * stepIndent + levelLineOffset;

const Expression: React.FC<ExpressionProps> = ({ origin, hasNext = false }) =>
	origin !== null &&
	origin.expressions.length > 0 && (
		<div style={{ position: 'relative', paddingLeft: stepIndent }}>
			{hasNext && <span aria-hidden="true" style={{ ...levelLineStyle, top: 0, bottom: -4, left: levelLineOffset }} />}
			<div data-searchable export-mono="true" style={codeStyle}>
				<OriginText origin={origin} />
			</div>
		</div>
	);

const RowButton: React.FC<RowButtonProps> = ({
	target,
	paddingLeft = stepPadding,
	isHighlighted = false,
	onHover,
	isOnCanvas,
	onShow,
	children,
}) => (
	<ButtonBase
		disabled={!isOnCanvas(target.table)}
		onClick={() => onShow(target)}
		onMouseEnter={() => onHover?.(true)}
		onMouseLeave={() => onHover?.(false)}
		onFocus={() => onHover?.(true)}
		onBlur={() => onHover?.(false)}
		sx={{
			backgroundColor: isHighlighted ? menuSelectedColor : undefined,
			display: 'block',
			width: '100%',
			padding: '3px 12px',
			paddingLeft: `${paddingLeft}px`,
			textAlign: 'left',
			fontSize: 13,
			overflowWrap: 'anywhere',
			'&:hover, &.Mui-focusVisible': { backgroundColor: menuHighlightColor },
		}}
	>
		{children}
	</ButtonBase>
);

const ColumnButton: React.FC<ColumnButtonProps> = ({
	column,
	target = column,
	depth = 0,
	openLevels = [],
	isStep = false,
	nameOf,
	isOnCanvas,
	onShow,
	children,
}) => {
	const { hovered, setHovered }: HoveredColumnContextValue = useContext(HoveredColumnContext);
	const key: string | null = isStep ? keyOfColumn(column) : null;

	return (
		<RowButton
			target={target}
			paddingLeft={stepPadding + depth * stepIndent}
			isHighlighted={key !== null && hovered === key}
			onHover={(isHovered) => setHovered(isHovered ? key : null)}
			isOnCanvas={isOnCanvas}
			onShow={onShow}
		>
			{openLevels.map((level) => (
				<span
					key={level}
					aria-hidden="true"
					style={{ ...levelLineStyle, top: 0, bottom: -1, left: leftOfLevel(level) }}
				/>
			))}
			{depth > 0 && (
				<>
					<span
						aria-hidden="true"
						style={{ ...levelLineStyle, top: 0, left: leftOfLevel(depth - 1), height: branchTop + 1 }}
					/>
					<span
						aria-hidden="true"
						style={{ ...levelLineStyle, top: branchTop, left: leftOfLevel(depth - 1), width: branchWidth, height: 1 }}
					/>
				</>
			)}
			<span data-searchable>
				<span style={{ color: 'rgba(0, 0, 0, 0.6)' }}>{nameOf(column.table)}.</span>
				<span style={{ fontWeight: 600 }}>{column.column}</span>
			</span>
			{children}
		</RowButton>
	);
};

const isEmptyPath = ({ edges, gaps }: ColumnPath): boolean => edges.length === 0 && gaps.length === 0;

const PathSections: React.FC<PathSectionProps> = ({ trace, direction, ...table }) => {
	const steps: TraceStep[] = listSteps(trace, direction);
	const influences: InfluenceSummary[] = listInfluences(trace, direction);
	const { nameOf } = table;

	return (
		<>
			{(steps.length > 0 || trace[direction].gaps.length > 0) && (
				<PanelSection kind={direction} {...pathTexts[direction]} count={countColumns(steps, trace.start)}>
					{steps.length === 0 && <div style={{ ...plainRowStyle, color: '#777' }}>{emptyTexts[direction]}</div>}
					{steps.map((step, index) => {
						const { column, depth, origin, isRepeated, hasNext, openLevels }: TraceStep = step;
						const notes: string[] = describeStep(step, direction, nameOf);

						return (
							<ColumnButton key={index} column={column} depth={depth} openLevels={openLevels} isStep {...table}>
								<TransformMark origin={origin} />
								{isRepeated && keyOfColumn(column) === keyOfColumn(trace.start) && (
									<span style={{ marginLeft: 6, color: '#777' }}>(self)</span>
								)}
								{notes.length > 0 && (
									<div style={noteStyle}>
										{hasNext && (
											<span
												aria-hidden="true"
												style={{ ...levelLineStyle, top: 0, bottom: -4, left: levelLineOffset }}
											/>
										)}
										{notes.map((note) => (
											<div key={note}>{note}</div>
										))}
									</div>
								)}
								{!isRepeated && <Expression origin={origin} hasNext={hasNext} />}
							</ColumnButton>
						);
					})}
				</PanelSection>
			)}

			{influences.length > 0 && (
				<PanelSection kind="influence" {...influenceTexts[direction]} count={influences.length}>
					{influences.map(({ source, target, kinds, conditions }) => (
						<ColumnButton
							key={`${keyOfColumn(source)}${target}`}
							column={source}
							target={direction === 'upstream' ? source : { table: target, column: null }}
							{...table}
						>
							<span style={{ color: influenceTextColor, fontWeight: 600 }}>{` ${describeInfluence(kinds)} `}</span>
							<span data-searchable>{nameOf(target)}</span>
							<div style={{ paddingLeft: stepIndent }}>
								<div export-mono="true" style={codeStyle}>
									{conditions.map((condition, index) => (
										<div key={index} data-searchable>
											<ExpressionText parts={splitCondition(condition)} />
										</div>
									))}
								</div>
							</div>
						</ColumnButton>
					))}
				</PanelSection>
			)}
		</>
	);
};

const ExplanationSection: React.FC<ExplanationSectionProps> = ({ trace, nameOf }) => {
	const tables: ExplainedTable[] = listExplanations(traceDirections.map((direction) => trace[direction]));

	return (
		tables.length > 0 && (
			<PanelSection
				kind="name"
				title="Names in expressions"
				hint="What aliases and columns of subqueries stand for"
				count={tables.reduce((count, { explanations }) => count + explanations.length, 0)}
			>
				{tables.map(({ table, explanations }) => (
					<div key={table} style={plainRowStyle}>
						<span data-searchable style={{ color: '#666' }}>
							{nameOf(table)}
						</span>
						<div export-mono="true" style={codeStyle}>
							{explanations.map(({ name, text }) => (
								<div key={`${name} ${text}`} data-searchable>
									<span style={{ color: markColor, fontWeight: 700 }}>{name}</span>
									{` = ${text}`}
								</div>
							))}
						</div>
					</div>
				))}
			</PanelSection>
		)
	);
};

const UncertainSection: React.FC<UncertainSectionProps> = ({ trace, nameOf, ...button }) => {
	const { possibleUses, notFollowed }: UncertainSummary = summarizeUncertain(trace);
	const groups: [string, GapSummary[]][] = [
		['May be used in', possibleUses],
		['Not followed', notFollowed],
	];

	return (
		possibleUses.length + notFollowed.length > 0 && (
			<PanelSection
				kind="gap"
				title="Uncertain"
				hint="What ch-flow cannot know for sure: sources and uses may be missing from the lists above"
				count={possibleUses.length + notFollowed.length}
			>
				{groups
					.filter(([, summaries]) => summaries.length > 0)
					.map(([title, summaries]) => (
						<div key={title} role="group" aria-label={title}>
							<div style={groupTitleStyle}>{title}</div>
							{summaries.map(({ table, reason }) => (
								<RowButton key={`${table} ${reason}`} target={{ table, column: null }} {...button}>
									<span data-searchable style={{ fontWeight: 600 }}>
										{nameOf(table)}
									</span>
									{` ${reason}`}
								</RowButton>
							))}
						</div>
					))}
			</PanelSection>
		)
	);
};

const TraceContent: React.FC<TraceContentProps> = ({ trace, onClose, ...table }) => {
	const listRef = useRef<HTMLDivElement>(null);
	const search: PanelSearch = usePanelSearch(listRef);

	return (
		<HoveredColumnProvider>
			<PanelSearchField search={search} onClose={onClose} />
			<div ref={listRef} style={{ minHeight: 0, overflowY: 'auto', userSelect: 'text' }}>
				<div style={{ backgroundColor: rowColors.start, padding: '6px 0 6px 4px' }}>
					<ColumnButton column={trace.start} {...table}>
						<TransformMark origin={findOrigin(trace.upstream.edges, trace.start)} />
						<Expression origin={findOrigin(trace.upstream.edges, trace.start)} />
						{trace.returnedTables.length > 0 && (
							<div style={{ ...noteStyle, color: 'rgba(0, 0, 0, 0.6)' }}>
								Reading it {trace.keepsRows ? 'also returns' : 'returns'} the rows of{' '}
								{trace.returnedTables.map(table.nameOf).join(', ')}
							</div>
						)}
					</ColumnButton>
				</div>
				{traceDirections.every((direction) => isEmptyPath(trace[direction])) && (
					<div style={{ padding: '8px 12px', color: '#777' }}>No sources or uses in the loaded definitions</div>
				)}
				{traceDirections.map((direction) => (
					<PathSections key={direction} trace={trace} direction={direction} {...table} />
				))}
				<ExplanationSection trace={trace} nameOf={table.nameOf} />
				<UncertainSection trace={trace} {...table} />
			</div>
		</HoveredColumnProvider>
	);
};

const ColumnLineagePanel: React.FC<ColumnLineagePanelProps> = ({ trace, onClose, ...table }) => (
	<Paper
		elevation={5}
		aria-label="ch-column-lineage"
		export-legend="true"
		style={{
			display: 'flex',
			flexDirection: 'column',
			width: 360,
			minHeight: 0,
			color: '#000',
			fontSize: 13,
			lineHeight: '20px',
			cursor: 'default',
		}}
	>
		<div
			style={{
				display: 'flex',
				alignItems: 'center',
				padding: '2px 4px 2px 12px',
				borderBottom: '1px solid #ddd',
				fontSize: 14,
				fontWeight: 500,
			}}
		>
			Column lineage
			<IconButton
				export-remove="true"
				size="small"
				aria-label="close-column-lineage"
				onClick={onClose}
				style={{ marginLeft: 'auto' }}
			>
				<CloseIcon fontSize="small" />
			</IconButton>
		</div>

		{trace ? (
			<TraceContent key={keyOfColumn(trace.start)} trace={trace} onClose={onClose} {...table} />
		) : (
			<div style={{ padding: '28px 24px', textAlign: 'center', fontSize: 14 }}>
				Click a column to show its lineage.
				<div style={{ marginTop: 6, color: '#777', fontSize: 12 }}>
					Expand a table or a materialized view to see its columns.
				</div>
			</div>
		)}
	</Paper>
);

export default memo(ColumnLineagePanel);
