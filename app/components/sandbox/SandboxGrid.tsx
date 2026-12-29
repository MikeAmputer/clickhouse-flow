import React, { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import type { SandboxCell, SandboxColumn, SandboxInputRow } from '../../sandbox/session';
import { listEmptyValues, listEnumNames } from '../../sandbox/cellValues';
import { canBeLong, isNullWord } from '../../sandbox/cellText';
import { maxDetailWidth, widenColumns, type DetailWidth } from '../../sandbox/columnWidths';
import { hasLineBreaks, showLineBreaks } from '../../sandbox/lineBreaks';
import { composeRowDetails, hasItems, type RowDetail } from '../../sandbox/rowDetails';
import { isTransferText } from '../../sandbox/transfer';
import { rowColors } from '../columnLineage/colors';
import SandboxResizeHandle from './SandboxResizeHandle';
import SandboxTextBox from './SandboxTextBox';
import { EnumSelect, FieldWidthsContext, TextInput, ValueItems, mutedStyle, type FieldWidths } from './SandboxValues';

export type SandboxDraft = {
	key: number;
	cells: SandboxInputRow;
	isOpen?: boolean;
};

export type SandboxDraftChanges = Record<string, SandboxCell | undefined>;

export type SandboxGridProps = {
	columns: readonly SandboxColumn[];
	rows: readonly SandboxCell[][];
	drafts: readonly SandboxDraft[];
	selected: ReadonlySet<number>;
	height: number;
	pickedColumn: string | null;
	onSelectedChange: (selected: ReadonlySet<number>) => void;
	onDraftChange: (key: number, changes: SandboxDraftChanges) => void;
	onDraftToggle: (key: number, isOpen: boolean) => void;
	onPaste: (text: string) => void;
	onDelete: () => void;
};

type ClickKeys = {
	ctrlKey: boolean;
	metaKey: boolean;
	shiftKey: boolean;
};

type OpenRows = {
	rows: readonly SandboxCell[][];
	indexes: ReadonlySet<number>;
};

type OpenRow = {
	index: number;
	height: number;
};

type OpenCell = {
	rows: readonly SandboxCell[][];
	name: string;
	text: string;
	anchor: DOMRect;
};

type ColumnWidths = {
	initial: number[];
	full: number[];
};

const rowHeight = 26;
const headerHeight = 40;
const overscan = 10;
const characterWidth = 7.9;
const maxColumnWidth = 420;
const minColumnWidth = 50;
const cellPadding = 20;
const enumArrowLength = 3;
const expandButtonLength = 2;
const rowNumberWidth = 76;

const selectedColor = '#d6e6f7';
const draftColor = '#fff7d6';
const selectedDraftColor = '#e3e6c8';
const pickedCellColor = `color-mix(in srgb, ${rowColors.start} 35%, transparent)`;
const borderColor = '#e0e0e0';
const borderStyle = `1px solid ${borderColor}`;
const lineAboveRow = `0 -1px ${borderColor}`;

const cellStyle: CSSProperties = {
	height: rowHeight,
	padding: '0 8px',
	borderRight: borderStyle,
	borderBottom: borderStyle,
	overflow: 'hidden',
	textOverflow: 'ellipsis',
	whiteSpace: 'nowrap',
};

const rowHeaderStyle: CSSProperties = {
	...cellStyle,
	position: 'sticky',
	left: 0,
	zIndex: 1,
	backgroundColor: '#f5f5f5',
	boxShadow: lineAboveRow,
	color: '#777',
	fontWeight: 400,
	textAlign: 'right',
	cursor: 'pointer',
	userSelect: 'none',
};

const headerStyle: CSSProperties = {
	position: 'sticky',
	top: 0,
	zIndex: 2,
	height: headerHeight,
	padding: '0 8px',
	backgroundColor: '#f5f5f5',
	borderRight: borderStyle,
	borderBottom: '1px solid #bdbdbd',
	textAlign: 'left',
	lineHeight: 1.25,
};

const pickedHeaderStyle: CSSProperties = { ...headerStyle, backgroundColor: rowColors.start };

const ellipsisStyle: CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };

const inputStyle: CSSProperties = {
	width: '100%',
	height: '100%',
	padding: '0 8px',
	border: 0,
	background: 'transparent',
	color: '#000',
	fontFamily: 'inherit',
	fontSize: 'inherit',
};

const openButtonStyle: CSSProperties = {
	position: 'absolute',
	top: 0,
	bottom: 0,
	left: 2,
	display: 'flex',
	alignItems: 'center',
	cursor: 'pointer',
};

const openIconStyle = { display: 'block', fontSize: 18 };

const detailCellStyle: CSSProperties = {
	padding: '3px 8px 8px',
	verticalAlign: 'top',
	borderRight: borderStyle,
	borderBottom: borderStyle,
	backgroundColor: '#fafafa',
};

const detailHeaderStyle: CSSProperties = {
	...detailCellStyle,
	position: 'sticky',
	left: 0,
	zIndex: 1,
	backgroundColor: '#f5f5f5',
	boxShadow: lineAboveRow,
};

const fullTextStyle: CSSProperties = {
	maxHeight: 300,
	overflow: 'auto',
	lineHeight: 1.45,
	whiteSpace: 'pre-wrap',
	overflowWrap: 'anywhere',
};

const noIndexes: ReadonlySet<number> = new Set();

const SandboxGrid: React.FC<SandboxGridProps> = (props) => {
	const {
		columns,
		rows,
		drafts,
		selected,
		height,
		pickedColumn,
		onSelectedChange,
		onDraftChange,
		onDraftToggle,
		onPaste,
		onDelete,
	} = props;
	const container = useRef<HTMLDivElement>(null);
	const pickedHeader = useRef<HTMLTableCellElement>(null);
	const anchor = useRef<number>(0);
	const draftCount = useRef<number>(drafts.length);
	const [scrollTop, setScrollTop] = useState<number>(0);

	const [opened, setOpened] = useState<OpenRows>({ rows, indexes: noIndexes });
	const [openCell, setOpenCell] = useState<OpenCell | null>(null);
	const [detailHeights, setDetailHeights] = useState<Record<string, number>>({});
	const [resized, setResized] = useState<Record<string, number>>({});
	const [detailWidths, setDetailWidths] = useState<ReadonlyMap<number, DetailWidth>>(new Map());
	const [resizedFields, setResizedFields] = useState<FieldWidths['widths']>({});
	const fieldWidths = useMemo<FieldWidths>(
		() => ({
			widths: resizedFields,
			onResize: (path, width) => setResizedFields((current) => ({ ...current, [path]: width })),
		}),
		[resizedFields],
	);

	const measured = useMemo<ColumnWidths>(() => measureColumns(columns, rows, drafts), [columns, rows, drafts]);
	const widths = useMemo<number[]>(
		() =>
			widenColumns(
				columns.map(({ name }, index) => resized[name] ?? measured.initial[index]),
				detailWidths,
				new Set(columns.flatMap(({ name }, index) => (name in resized ? [index] : []))),
			),
		[columns, measured, resized, detailWidths],
	);
	const hasItemColumns = useMemo<boolean>(() => columns.some((column) => hasItems(column.type)), [columns]);
	const hasEditableItems = useMemo<boolean>(
		() => columns.some((column) => column.editable && hasItems(column.type)),
		[columns],
	);

	const openIndexes: ReadonlySet<number> = opened.rows === rows ? opened.indexes : noIndexes;
	const openRows: OpenRow[] = [
		...Array.from(openIndexes)
			.sort((a, b) => a - b)
			.map((index) => ({ index, height: detailHeights[composeRowKey(index)] ?? 0 })),
		...drafts.flatMap((draft, index) =>
			draft.isOpen ? [{ index: rows.length + index, height: detailHeights[composeRowKey(index, draft)] ?? 0 }] : [],
		),
	];
	const detailsHeight: number = openRows.reduce((sum, row) => sum + row.height, 0);

	const total: number = rows.length + drafts.length;
	const first: number = Math.max(0, Math.min(total, findRowAt(scrollTop, openRows)) - overscan);
	const last: number = Math.min(total, findRowAt(scrollTop + height, openRows) + 1 + overscan);
	const firstTop: number = findRowTop(first, openRows);
	const lastTop: number = findRowTop(last, openRows);

	const onDetailsResize = useCallback((key: string, detailHeight: number): void => {
		setDetailHeights((heights) => (heights[key] === detailHeight ? heights : { ...heights, [key]: detailHeight }));
	}, []);

	const onDetailWiden = useCallback((position: number, span: number, width: number): void => {
		setDetailWidths((current) => {
			const known: DetailWidth | undefined = current.get(position);

			return known && known.span === span && known.width >= width
				? current
				: new Map(current).set(position, { span, width });
		});
	}, []);

	useEffect(() => {
		const previous: number = draftCount.current;
		const added: number = drafts.length - previous;

		draftCount.current = drafts.length;

		if (added <= 0 || !container.current) {
			return;
		}

		container.current.scrollTop = (rows.length + previous) * rowHeight + detailsHeight;

		if (added > 1) {
			return;
		}

		requestAnimationFrame(() => {
			requestAnimationFrame(() => {
				const inputs = container.current?.querySelectorAll<HTMLElement>(
					'tr[data-draft]:last-of-type :is(input, select)',
				);

				inputs?.[0]?.focus();
			});
		});
	}, [drafts.length, rows.length, detailsHeight]);

	useEffect(() => {
		if (pickedColumn === null || !container.current || !pickedHeader.current) {
			return;
		}

		const left: number = pickedHeader.current.offsetLeft - rowNumberWidth;
		const right: number = pickedHeader.current.offsetLeft + pickedHeader.current.offsetWidth;
		const { scrollLeft, clientWidth } = container.current;

		if (left < scrollLeft) {
			container.current.scrollLeft = left;
		} else if (right > scrollLeft + clientWidth) {
			container.current.scrollLeft = Math.min(left, right - clientWidth);
		}
	}, [pickedColumn]);

	const select = (index: number, keys: ClickKeys): void => {
		const isToggled: boolean = keys.ctrlKey || keys.metaKey;

		if (keys.shiftKey) {
			const start: number = Math.min(anchor.current, index);
			const range: number[] = Array.from({ length: Math.abs(anchor.current - index) + 1 }, (_, i) => start + i);

			onSelectedChange(new Set(isToggled ? [...selected, ...range] : range));
			return;
		}

		anchor.current = index;

		if (!isToggled) {
			onSelectedChange(new Set([index]));
			return;
		}

		const next: Set<number> = new Set(selected);

		if (!next.delete(index)) {
			next.add(index);
		}

		onSelectedChange(next);
	};

	const onKeyDown = (event: React.KeyboardEvent): void => {
		if (event.key === 'Escape') {
			container.current?.focus({ preventScroll: true });
			return;
		}

		if (event.target instanceof Element && event.target.closest('input, select, [data-details]')) {
			return;
		}

		if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
			event.preventDefault();
			onSelectedChange(new Set(Array.from({ length: total }, (_, index) => index)));
		} else if (event.key === 'Delete') {
			onDelete();
		}
	};

	const onPasteText = (event: React.ClipboardEvent): void => {
		const text: string = event.clipboardData.getData('text/plain');

		if (event.target instanceof Element && event.target.closest('[data-details]')) {
			return;
		}

		if (event.target instanceof HTMLInputElement && !isTransferText(text)) {
			return;
		}

		event.preventDefault();
		onPaste(text);
	};

	const toggleRow = (index: number): void => {
		setOpened((current) => {
			const indexes: Set<number> = new Set(current.rows === rows ? current.indexes : noIndexes);

			if (!indexes.delete(index)) {
				indexes.add(index);
			}

			return { rows, indexes };
		});
	};

	const isCut = (cell: SandboxCell | undefined, position: number): boolean =>
		cell != null && (hasLineBreaks(cell) || measureText(cell) > widths[position]);

	const showWholeText = (element: HTMLElement, cell: SandboxCell, name: string): void => {
		if (cell && (hasLineBreaks(cell) || element.scrollWidth > element.clientWidth)) {
			setOpenCell({ rows, name, text: cell, anchor: element.getBoundingClientRect() });
		}
	};

	const readCells = (index: number, draft: SandboxDraft | undefined): readonly (SandboxCell | undefined)[] =>
		draft ? columns.map((column) => draft.cells[column.name]) : rows[index];

	const colorOf = (name: string): string | undefined => (name === pickedColumn ? pickedCellColor : undefined);

	const resize = (name: string, width: number): void => {
		setResized((widthsByName) => ({ ...widthsByName, [name]: Math.max(minColumnWidth, width) }));
	};

	return (
		<div
			ref={container}
			tabIndex={0}
			aria-label="sandbox-rows"
			onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
			onKeyDown={onKeyDown}
			onPaste={onPasteText}
			style={{ flex: 1, minHeight: 0, overflow: 'auto', outline: 'none' }}
		>
			<table
				role="grid"
				aria-rowcount={total + 1}
				style={{
					tableLayout: 'fixed',
					width: widths.reduce((sum, width) => sum + width, rowNumberWidth),
					borderCollapse: 'separate',
					borderSpacing: 0,
					fontFamily: 'var(--font-jb-mono-regular), monospace',
					fontSize: 13,
				}}
			>
				<colgroup>
					<col style={{ width: rowNumberWidth }} />
					{widths.map((width, index) => (
						<col key={columns[index].name} style={{ width }} />
					))}
				</colgroup>

				<thead>
					<tr>
						<th aria-label="row number" style={{ ...headerStyle, left: 0, zIndex: 3 }} />
						{columns.map((column, position) => (
							<th
								key={column.name}
								ref={column.name === pickedColumn ? pickedHeader : undefined}
								scope="col"
								style={column.name === pickedColumn ? pickedHeaderStyle : headerStyle}
								title={`${column.name} | ${column.type}`}
							>
								<div style={{ ...ellipsisStyle, fontWeight: 600 }}>{column.name}</div>
								<div
									style={{
										...ellipsisStyle,
										fontSize: 11,
										fontWeight: 400,
										color: column.name === pickedColumn ? '#333' : '#777',
									}}
								>
									{column.type}
								</div>
								<SandboxResizeHandle
									label={`Resize ${column.name}`}
									onResize={(width) => resize(column.name, width)}
									onFit={() =>
										resize(
											column.name,
											Math.max(
												measured.full[position],
												widenColumns(measured.initial, detailWidths, new Set())[position],
											),
										)
									}
								/>
							</th>
						))}
					</tr>
				</thead>

				<tbody>
					{first > 0 && <tr aria-hidden="true" style={{ height: firstTop }} />}

					{Array.from({ length: Math.max(0, last - first) }, (_, offset) => first + offset).map((index) => {
						const isSelected: boolean = selected.has(index);
						const draft: SandboxDraft | undefined = drafts[index - rows.length];
						const rowKey: string = composeRowKey(index, draft);
						const isOpen: boolean = draft ? (draft.isOpen ?? false) : openIndexes.has(index);
						const canOpen: boolean = isOpen || (draft ? hasEditableItems : hasItemColumns);

						const rowHeader = (
							<th
								scope="row"
								title={draft && 'Not saved yet'}
								onClick={draft && ((event) => select(index, event))}
								style={rowHeaderStyle}
							>
								{canOpen && (
									<button
										type="button"
										aria-label="Items"
										aria-expanded={isOpen}
										title={isOpen ? 'Hide items' : 'Show items'}
										onClick={(event) => {
											event.stopPropagation();

											if (draft) {
												onDraftToggle(draft.key, !isOpen);
											} else {
												toggleRow(index);
											}
										}}
										style={openButtonStyle}
									>
										{isOpen ? <KeyboardArrowDownIcon sx={openIconStyle} /> : <ChevronRightIcon sx={openIconStyle} />}
									</button>
								)}
								{draft ? '+' : index + 1}
							</th>
						);

						return (
							<React.Fragment key={rowKey}>
								{draft ? (
									<tr
										data-draft="true"
										aria-rowindex={index + 2}
										aria-selected={isSelected}
										style={{ backgroundColor: isSelected ? selectedDraftColor : draftColor }}
									>
										{rowHeader}
										{columns.map((column) =>
											column.editable ? (
												<td
													key={column.name}
													style={{ ...cellStyle, padding: 0, backgroundColor: colorOf(column.name) }}
												>
													<DraftCell
														column={column}
														value={draft.cells[column.name]}
														onChange={(value) => onDraftChange(draft.key, { [column.name]: value })}
														onFocus={() => {
															if (!isSelected) {
																select(index, { ctrlKey: false, metaKey: false, shiftKey: false });
															}

															if (!isOpen && hasItems(column.type)) {
																onDraftToggle(draft.key, true);
															}
														}}
													/>
												</td>
											) : (
												<td
													key={column.name}
													style={{ ...cellStyle, backgroundColor: colorOf(column.name) ?? 'rgba(0, 0, 0, 0.06)' }}
												/>
											),
										)}
									</tr>
								) : (
									<tr
										aria-rowindex={index + 2}
										aria-selected={isSelected}
										onClick={(event) => select(index, event)}
										style={{ backgroundColor: isSelected ? selectedColor : undefined }}
									>
										{rowHeader}
										{rows[index].map((cell, position) => (
											<td
												key={columns[position].name}
												title={isCut(cell, position) ? (cell as string) : undefined}
												onDoubleClick={(event) => showWholeText(event.currentTarget, cell, columns[position].name)}
												style={{ ...cellStyle, backgroundColor: colorOf(columns[position].name) }}
											>
												{cell ? (
													showLineBreaks(cell)
												) : (
													<span style={mutedStyle}>{cell === null ? 'NULL' : 'empty'}</span>
												)}
											</td>
										))}
									</tr>
								)}

								{isOpen && (
									<FieldWidthsContext.Provider value={fieldWidths}>
										<RowDetails
											rowKey={rowKey}
											columns={columns}
											cells={readCells(index, draft)}
											onChange={draft ? (changes) => onDraftChange(draft.key, changes) : null}
											onResize={onDetailsResize}
											onWiden={onDetailWiden}
										/>
									</FieldWidthsContext.Provider>
								)}
							</React.Fragment>
						);
					})}

					{last < total && <tr aria-hidden="true" style={{ height: findRowTop(total, openRows) - lastTop }} />}
				</tbody>
			</table>

			{openCell?.rows === rows && (
				<SandboxTextBox
					label={openCell.name}
					text={openCell.text}
					anchor={openCell.anchor}
					onChange={null}
					onClose={() => setOpenCell(null)}
				/>
			)}
		</div>
	);
};

type DraftCellProps = {
	column: SandboxColumn;
	value: SandboxCell | undefined;
	onChange: (value: SandboxCell | undefined) => void;
	onFocus: () => void;
};

const DraftCell: React.FC<DraftCellProps> = ({ column, value, onChange, onFocus }) => {
	const change = (text: string): void => {
		if (text === '') {
			onChange(undefined);
		} else {
			onChange(isNullWord(text, column.type) ? null : text);
		}
	};

	if (listEnumNames(column.type)) {
		return (
			<EnumSelect
				label={column.name}
				type={column.type}
				value={value}
				defaultKind={column.kind}
				onChange={onChange}
				onFocus={onFocus}
				style={{ ...inputStyle, padding: '0 4px' }}
			/>
		);
	}

	return (
		<TextInput
			label={column.name}
			type={column.type}
			text={value ?? ''}
			value={value}
			emptyValues={listEmptyValues(column.type, column.kind)}
			onTextChange={change}
			onEmptyChange={onChange}
			onFocus={onFocus}
			acceptsRows
			style={inputStyle}
		/>
	);
};

type RowDetailsProps = {
	rowKey: string;
	columns: readonly SandboxColumn[];
	cells: readonly (SandboxCell | undefined)[];
	onChange: ((changes: SandboxInputRow) => void) | null;
	onResize: (rowKey: string, height: number) => void;
	onWiden: (position: number, span: number, width: number) => void;
};

type DetailContentProps = {
	position: number;
	span: number;
	onWiden: (position: number, span: number, width: number) => void;
};

const DetailContent: React.FC<React.PropsWithChildren<DetailContentProps>> = ({
	position,
	span,
	onWiden,
	children,
}) => {
	const content = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const element = content.current as HTMLDivElement;
		const observer: ResizeObserver = new ResizeObserver(() =>
			onWiden(position, span, Math.ceil(element.getBoundingClientRect().width) + cellPadding),
		);

		observer.observe(element);

		return () => observer.disconnect();
	}, [position, span, onWiden]);

	return (
		<div ref={content} style={{ width: 'max-content', maxWidth: `max(100%, ${maxDetailWidth - cellPadding}px)` }}>
			{children}
		</div>
	);
};

const RowDetails: React.FC<RowDetailsProps> = ({ rowKey, columns, cells, onChange, onResize, onWiden }) => {
	const header = useRef<HTMLTableCellElement>(null);

	const details: Map<number, RowDetail> = new Map(
		composeRowDetails(
			columns.flatMap((column, position) =>
				onChange && !column.editable ? [] : [{ position, column, value: cells[position] }],
			),
		).map((detail): [number, RowDetail] => [detail.position, detail]),
	);

	useEffect(() => {
		const element = header.current as HTMLTableCellElement;
		const observer: ResizeObserver = new ResizeObserver(() => onResize(rowKey, element.offsetHeight));

		observer.observe(element);

		return () => observer.disconnect();
	}, [rowKey, onResize]);

	const detailCells: React.ReactNode[] = [];

	for (let position = 0; position < columns.length; position += details.get(position)?.span ?? 1) {
		const detail: RowDetail | undefined = details.get(position);

		detailCells.push(
			<td key={columns[position].name} colSpan={detail?.span} style={detailCellStyle}>
				{detail && (
					<div role="group" aria-label={detail.name} style={{ overflowX: 'auto' }}>
						{detail.kind === 'text' ? (
							<div style={fullTextStyle}>{detail.text}</div>
						) : (
							<DetailContent position={position} span={detail.span} onWiden={onWiden}>
								<ValueItems
									label={detail.name}
									path={detail.name}
									fields={detail.fields}
									items={detail.items}
									isList={detail.isList}
									onChange={onChange && ((items) => onChange(detail.toCells(items)))}
								/>
							</DetailContent>
						)}
					</div>
				)}
			</td>,
		);
	}

	return (
		<tr data-details="true">
			<td ref={header} style={detailHeaderStyle} />
			{detailCells}
		</tr>
	);
};

function composeRowKey(index: number, draft?: SandboxDraft): string {
	return draft ? `draft-${draft.key}` : `row-${index}`;
}

function findRowTop(index: number, openRows: readonly OpenRow[]): number {
	return openRows.reduce((top, row) => (row.index < index ? top + row.height : top), index * rowHeight);
}

function findRowAt(offset: number, openRows: readonly OpenRow[]): number {
	let detailsAbove = 0;

	for (const { index, height } of openRows) {
		const detailsTop: number = (index + 1) * rowHeight + detailsAbove;

		if (offset < detailsTop) {
			break;
		}

		if (offset < detailsTop + height) {
			return index;
		}

		detailsAbove += height;
	}

	return Math.floor((offset - detailsAbove) / rowHeight);
}

function measureText(text: string): number {
	return text.length * characterWidth + cellPadding;
}

function measureColumns(
	columns: readonly SandboxColumn[],
	rows: readonly SandboxCell[][],
	drafts: readonly SandboxDraft[],
): ColumnWidths {
	const lengths: number[] = columns.map((column) => Math.max(column.name.length, Math.min(column.type.length, 20)));

	const include = (index: number, length: number): void => {
		lengths[index] = Math.max(lengths[index], length);
	};

	rows.forEach((row) => row.forEach((cell, index) => include(index, cell?.length || 5)));
	drafts.forEach(({ cells }) =>
		columns.forEach(({ name, type }, index) =>
			include(index, (cells[name]?.length ?? 0) + (canBeLong(type) ? expandButtonLength : 0)),
		),
	);

	columns.forEach(({ type, editable }, index) => {
		if (editable) {
			(listEnumNames(type) ?? []).forEach((name) => include(index, name.length + enumArrowLength));
		}
	});

	const full: number[] = lengths.map((length, index) =>
		Math.ceil(Math.max(columns[index].editable ? 140 : 90, length * characterWidth + cellPadding)),
	);

	return { initial: full.map((width) => Math.min(maxColumnWidth, width)), full };
}

export default SandboxGrid;
