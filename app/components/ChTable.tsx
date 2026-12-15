import React, { useContext, useState } from 'react';
import { styled } from '@mui/material/styles';
import ChColumn, { ChColumnProps } from './ChColumn';
import { SearchContext } from './ChSearch';
import ChEngineRow from './ChEngineRow';
import ChTableHeader from './ChTableHeader';
import ChEngineHeader, { ChRefreshableProps } from './ChEngineHeader';
import SqlTableInfo from './SqlTableInfo';
import { MaterializedViewsConfig } from '../config';

import { Table, TableBody, TableCell, TableContainer, TableRow, Paper, Collapse, Box } from '@mui/material';

const ownDataHeaderColor = '#000';
const viewHeaderColor = '#383838';
const rowsUnderlayColor = '#ebebeb';

interface TableStyledProps {
	hasowndata?: boolean;
	borderwidth?: number;
}

const StyledTable = styled(Table)<TableStyledProps>(({ hasowndata, borderwidth }) => ({
	borderCollapse: 'separate',
	borderSpacing: 0,
	background: hasowndata ? ownDataHeaderColor : viewHeaderColor,
	minWidth: 250,
	borderStyle: 'solid',
	borderWidth: borderwidth ?? 0,
	borderColor: hasowndata ? ownDataHeaderColor : viewHeaderColor,
}));

export type ChTableProps = {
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
	refreshable: ChRefreshableProps | null;
	asSelect: string | null;
	createCommand: string;
	materializedViewsConfig: MaterializedViewsConfig;
};

const ChTable: React.FC<ChTableProps> = (table) => {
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
	const [engineOpen, setEngineOpen] = useState(false);

	const engineKeys: [name: string, value: string][] = [
		['ORDER BY', table.sortingKey],
		['PARTITION BY', table.partitionKey],
		['PRIMARY KEY', table.primaryKey],
		['SAMPLE BY', table.samplingKey],
	];

	const nonEmptyEngineKeys = engineKeys.filter((key) => key[1] != null && key[1].trim() !== '');
	const engineRows: [name: string, value: string | string[]][] =
		table.engineRowArguments.length > 0
			? [...nonEmptyEngineKeys, ['ENGINE ARGUMENTS', table.engineRowArguments]]
			: nonEmptyEngineKeys;

	const search = useContext(SearchContext);
	const isSearching: boolean = search.matches != null;
	const isTableMatch: boolean = search.matches?.tables.has(table.fullName) ?? false;
	const isActiveTable: boolean = search.activeTable === table.fullName;
	const matchedColumns: Set<number> | null = search.matches?.columns.get(table.fullName) ?? null;
	const columnsRendered: boolean = columnsOpen && sqlText == null;
	const hiddenColumnMatches: number = !columnsRendered && matchedColumns ? matchedColumns.size : 0;

	return (
		<TableContainer
			component={Paper}
			elevation={5}
			aria-label="ch-table-container"
			data-search-match={isTableMatch || undefined}
			sx={{
				opacity: isSearching && !isTableMatch ? 0.25 : 1,
				outline: isTableMatch ? `4px solid ${isActiveTable ? '#ff6d00' : '#ffb300'}` : 'none',
				transition: 'opacity 0.15s',
			}}
		>
			<StyledTable size={'small'} aria-label="ch-table" hasowndata={table.hasOwnData}>
				<TableBody>
					<ChTableHeader
						name={table.presentationName}
						hasOwnData={table.hasOwnData}
						openState={[columnsOpen, setColumnsOpen]}
						highlight={search.query}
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
												<SqlTableInfo key={`${table.fullName}_sql`} sqlText={sqlText} />
											) : (
												table.columns.map((column) => (
													<ChColumn
														key={`${table.fullName}_${column.position}`}
														{...column}
														highlight={matchedColumns?.has(column.position) ? search.query : null}
														flat={isTableMatch}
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
						hasEngineKeys={engineRows.length > 0}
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
										</TableBody>
									</Table>
								</Box>
							</Collapse>
						</TableCell>
					</TableRow>
				</TableBody>
			</StyledTable>
		</TableContainer>
	);
};

export default ChTable;
