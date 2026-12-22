import React, { createContext, memo, useContext, useState } from 'react';
import { styled } from '@mui/material/styles';
import ChColumn, { ChColumnProps } from './ChColumn';
import { SearchContext } from './ChSearch';
import ChEngineRow from './ChEngineRow';
import ChTableHeader from './ChTableHeader';
import ChEngineHeader, { ChRefreshableProps } from './ChEngineHeader';
import SqlTableInfo from './SqlTableInfo';
import ChProjections from './ChProjections';
import type { ChProjection } from '../schema/ChProjection';
import { DiffPanelContext, type OpenDiffPanel } from './ChDiffPanel';
import { MaterializedViewsConfig } from '../config';
import { diffColors } from '../ui/diffColors';
import { ownDataStyling } from '@/app/ui/ownDataStyling';

import { Table, TableBody, TableCell, TableContainer, TableRow, Paper, Collapse, Box } from '@mui/material';

const ownDataHeaderColor = '#000';
const viewHeaderColor = '#383838';
const rowsUnderlayColor = '#ebebeb';

export const FadedTablesContext = createContext<ReadonlySet<string>>(new Set());

interface TableStyledProps {
	hasowndata?: boolean;
	borderwidth?: number;
}

const StyledTable = styled(
	Table,
	ownDataStyling,
)<TableStyledProps>(({ hasowndata, borderwidth }) => ({
	borderCollapse: 'separate',
	borderSpacing: 0,
	background: hasowndata ? ownDataHeaderColor : viewHeaderColor,
	minWidth: 250,
	borderStyle: 'solid',
	borderWidth: borderwidth ?? 0,
	borderColor: hasowndata ? ownDataHeaderColor : viewHeaderColor,
}));

export type ChTableDefinitions = {
	base: string | null;
	target: string | null;
};

export type ChTableDiffProps = {
	status: 'added' | 'removed' | 'changed' | 'environment' | 'same';
	label: string | null;
	changedRows: Record<string, string>;
	definitions: ChTableDefinitions | null;
};

export type ChTableProps = {
	diff?: ChTableDiffProps;
	fullName: string;
	presentationName: string;
	engine: string;
	engineArguments: string[];
	engineRowArguments: string[];
	hasOwnData: boolean;
	hasStats: boolean;
	columns: ChColumnProps[];
	partitionKey: string;
	sortingKey: string;
	primaryKey: string;
	samplingKey: string;
	projections?: ChProjection[];
	refreshable: ChRefreshableProps | null;
	asSelect: string | null;
	createCommand: string;
	materializedViewsConfig: MaterializedViewsConfig;
};

const ChTable: React.FC<ChTableProps> = (table) => {
	const openDiffPanel = useContext(DiffPanelContext);
	const search = useContext(SearchContext);
	const isFaded: boolean = useContext(FadedTablesContext).has(table.fullName);
	const isSearching: boolean = search.matches != null;
	const isTableMatch: boolean = search.matches?.tables.has(table.fullName) ?? false;
	const isActiveTable: boolean = search.activeTable === table.fullName;
	const isUnchanged: boolean = table.diff?.status === 'same' || table.diff?.status === 'environment';
	const isDimmed: boolean = isSearching ? !isTableMatch : isUnchanged;
	const opacity: number = isDimmed ? (isSearching ? 0.25 : 0.55) : 1;

	return (
		<TableContainer
			component={Paper}
			elevation={5}
			aria-label="ch-table-container"
			data-search-match={isTableMatch || undefined}
			style={{
				opacity: isFaded ? Math.min(opacity, 0.35) : opacity,
				outline: isTableMatch ? `4px solid ${isActiveTable ? '#ff6d00' : '#ffb300'}` : 'none',
				transition: 'opacity 0.15s',
			}}
		>
			<ChTableContent
				table={table}
				openDiffPanel={openDiffPanel}
				query={isTableMatch ? search.query : ''}
				matchedColumns={search.matches?.columns.get(table.fullName) ?? null}
			/>
		</TableContainer>
	);
};

type ChTableContentProps = {
	table: ChTableProps;
	openDiffPanel: OpenDiffPanel | null;
	query: string;
	matchedColumns: Set<number> | null;
};

const ChTableContent = memo(function ChTableContent({
	table,
	openDiffPanel,
	query,
	matchedColumns,
}: ChTableContentProps): React.ReactElement {
	const isMatView = table.engine === 'MaterializedView';
	const matViewRenderMode = table.materializedViewsConfig.renderMode;
	let sqlText: string | null = null;

	if (isMatView) {
		switch (matViewRenderMode) {
			case 'AS_SELECT':
				sqlText = table.asSelect;
				break;

			case 'CREATE_COMMAND':
				sqlText = table.createCommand;
				break;
		}
	}

	const [columnsOpen, setColumnsOpen] = useState(!isMatView);
	const changedRows: Record<string, string> = table.diff?.changedRows ?? {};
	const [engineOpen, setEngineOpen] = useState(false);

	const engineKeys: [name: string, value: string][] = [
		['ORDER BY', table.sortingKey],
		['PARTITION BY', table.partitionKey],
		['PRIMARY KEY', table.primaryKey],
		['SAMPLE BY', table.samplingKey],
	];

	const nonEmptyEngineKeys = engineKeys
		.filter(([name, value]) => (value != null && value.trim() !== '') || name in changedRows)
		.map(([name, value]): [name: string, value: string] => [name, changedRows[name] ?? value]);
	const changedEngine: [name: string, value: string][] =
		'ENGINE' in changedRows ? [['ENGINE', changedRows.ENGINE]] : [];
	const engineRows: [name: string, value: string | string[]][] =
		table.engineRowArguments.length > 0
			? [...changedEngine, ...nonEmptyEngineKeys, ['ENGINE ARGUMENTS', table.engineRowArguments]]
			: [...changedEngine, ...nonEmptyEngineKeys];

	const projections: ChProjection[] = table.projections ?? [];

	const openDiff: (() => void) | null =
		openDiffPanel && table.diff?.definitions ? () => openDiffPanel(table.fullName) : null;

	const columnsRendered: boolean = columnsOpen && sqlText == null;
	const hiddenColumnMatches: number = !columnsRendered && matchedColumns ? matchedColumns.size : 0;

	return (
		<StyledTable size={'small'} aria-label="ch-table" hasowndata={table.hasOwnData}>
			<TableBody>
				{table.diff?.label && table.diff.status !== 'same' && (
					<TableRow export-trim="true">
						<TableCell
							export-trim="true"
							colSpan={2}
							data-diff-label="true"
							role={openDiff ? 'button' : undefined}
							tabIndex={openDiff ? 0 : undefined}
							className={openDiff ? 'nodrag' : undefined}
							onClick={
								openDiff
									? (event) => {
											event.stopPropagation();
											openDiff();
										}
									: undefined
							}
							onKeyDown={
								openDiff
									? (event) => {
											if (event.key === 'Enter' || event.key === ' ') {
												event.preventDefault();
												event.stopPropagation();
												openDiff();
											}
										}
									: undefined
							}
							style={{
								cursor: openDiff ? 'pointer' : undefined,
								backgroundColor: diffColors[table.diff.status].strong,
								color: '#fff',
								fontSize: 11,
								fontWeight: 500,
								lineHeight: 1.3,
								padding: '3px 8px',
								border: 0,
							}}
						>
							<span style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
								<span>{table.diff.label}</span>
								{openDiff && (
									<span export-hide="true" style={{ textDecoration: 'underline', whiteSpace: 'nowrap' }}>
										view diff
									</span>
								)}
							</span>
						</TableCell>
					</TableRow>
				)}

				<ChTableHeader
					name={table.presentationName}
					hasOwnData={table.hasOwnData}
					openState={[columnsOpen, setColumnsOpen]}
					highlight={query}
					note={
						hiddenColumnMatches > 0
							? `${hiddenColumnMatches} column${hiddenColumnMatches === 1 ? '' : 's'} match`
							: null
					}
				/>

				<TableRow>
					<TableCell
						style={{
							paddingBottom: 0,
							paddingTop: 0,
							padding: 0,
							borderWidth: 0,
						}}
						colSpan={2}
					>
						<Collapse in={columnsOpen} timeout="auto" unmountOnExit>
							<Box>
								<Table
									size="small"
									aria-label="table-info"
									style={{ borderCollapse: 'separate', borderSpacing: 0, background: rowsUnderlayColor }}
								>
									<TableBody>
										{sqlText != null ? (
											<SqlTableInfo key={`${table.fullName}_sql`} sqlText={sqlText} highlight={query} />
										) : (
											table.columns.map((column) => (
												<ChColumn
													key={`${table.fullName}_${column.position}`}
													{...column}
													highlight={matchedColumns?.has(column.position) ? query : null}
													flat={query !== ''}
												/>
											))
										)}
									</TableBody>
								</Table>
							</Box>
						</Collapse>
					</TableCell>
				</TableRow>

				{!columnsOpen ? (
					<TableRow>
						<TableCell style={{ paddingBottom: 0, paddingTop: 0, padding: 0, borderWidth: 0 }} colSpan={2}>
							<Box sx={{ height: 2, borderRadius: 0, bgcolor: '#fff' }} />
						</TableCell>
					</TableRow>
				) : (
					<></>
				)}

				<ChEngineHeader
					engineName={table.engine}
					engineArguments={table.engineArguments}
					hasOwnData={table.hasOwnData}
					hasEngineKeys={engineRows.length > 0 || projections.length > 0}
					openState={[engineOpen, setEngineOpen]}
					refreshable={table.refreshable}
				/>

				<TableRow>
					<TableCell
						style={{
							paddingBottom: 0,
							paddingTop: 0,
							padding: 0,
							borderWidth: 0,
						}}
						colSpan={2}
					>
						<Collapse in={engineOpen} timeout="auto" unmountOnExit>
							<Box>
								<Table
									size="small"
									aria-label="engine-info"
									style={{ borderCollapse: 'separate', borderSpacing: 0, background: rowsUnderlayColor }}
								>
									<TableBody>
										{engineRows.map((row, index) => (
											<ChEngineRow
												key={`${table.fullName}_${row[0]}`}
												position={index + 1}
												name={row[0]}
												value={row[1]}
											/>
										))}
										{projections.length > 0 && (
											<ChProjections position={engineRows.length + 1} projections={projections} />
										)}
									</TableBody>
								</Table>
							</Box>
						</Collapse>
					</TableCell>
				</TableRow>
			</TableBody>
		</StyledTable>
	);
});

export default memo(ChTable);
