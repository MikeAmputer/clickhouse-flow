import React, { useEffect, useState } from 'react';
import type { Faker } from '@faker-js/faker';
import { CircularProgress, Snackbar } from '@mui/material';
import AddIcon from '@mui/icons-material/Add';
import AutoAwesomeIcon from '@mui/icons-material/AutoAwesomeOutlined';
import CallMergeIcon from '@mui/icons-material/CallMerge';
import CloseIcon from '@mui/icons-material/Close';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import CopyAllIcon from '@mui/icons-material/CopyAll';
import ContentPasteIcon from '@mui/icons-material/ContentPaste';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined';
import DownloadIcon from '@mui/icons-material/FileDownloadOutlined';
import LayersClearIcon from '@mui/icons-material/LayersClear';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import RefreshIcon from '@mui/icons-material/Refresh';
import SaveIcon from '@mui/icons-material/SaveOutlined';
import {
	clearSandboxTables,
	copySandboxRows,
	copySandboxText,
	deleteSandboxRows,
	pasteSandboxRows,
	readSandboxTable,
	type CopyTextResult,
	type ReadSandboxResult,
	type SandboxFailure,
	type SerializedValues,
} from '../../sandbox/actions';
import {
	canCopyRows,
	findDownstream,
	isViewRole,
	type SandboxRole,
	type SandboxSelection,
} from '../../sandbox/selection';
import type { ViewParameter } from '../../schema/definition';
import type { SandboxCell, SandboxInputRow, SandboxTableData } from '../../sandbox/session';
import { composeStartValues, listMissingValues } from '../../sandbox/viewParameters';
import { composeFakeRows } from '../../sandbox/fakeRows';
import { writeClipboard } from '../../sandbox/clipboard';
import {
	composeTransferText,
	maxRequestBytes,
	splitTransferText,
	transferFormat,
	type TransferLines,
} from '../../sandbox/transfer';
import { GenerateDialog, PasteDialog, RowCountDialog } from './SandboxDialogs';
import SandboxGrid, { type SandboxDraft, type SandboxDraftChanges } from './SandboxGrid';
import SandboxParameters from './SandboxParameters';
import { ReadOnlyContext } from './SandboxValues';
import { PanelButton, PanelMenu, PanelSeparator, type PanelChoice } from './SandboxToolbar';

export type SandboxMessage = {
	severity: 'error' | 'warning' | 'info';
	paragraphs: string[];
};

export function composeOutcome(done: string, failures: string[]): SandboxMessage[] {
	const success: SandboxMessage = { severity: 'info', paragraphs: [done] };

	return failures.length > 0 ? [success, { severity: 'warning', paragraphs: failures }] : [success];
}

export type RunInSandbox = <T extends { ok: true }>(action: () => Promise<T | SandboxFailure>) => Promise<T | null>;

export type ParameterValues = {
	typed: SandboxInputRow;
	applied: SandboxInputRow | null;
};

export type SandboxTableProps = {
	configName: string;
	id: string;
	table: string;
	engine: string;
	copyEngine: string;
	hasProjections: boolean;
	parameters: readonly ViewParameter[];
	parameterValues: ParameterValues | undefined;
	areParametersOpen: boolean;
	allowsRealData: boolean;
	maxRows: number;
	role: SandboxRole;
	selection: SandboxSelection;
	height: number;
	pickedColumn: string | null;
	drafts: readonly SandboxDraft[];
	version: number;
	isBusy: boolean;
	run: RunInSandbox;
	onDraftsChange: (drafts: SandboxDraft[]) => void;
	onParametersChange: (values: ParameterValues) => void;
	onParametersToggle: () => void;
	onSave: () => void;
	onMessage: (...messages: SandboxMessage[]) => void;
	onReadError: (error: string) => void;
	onRead: (hasMore: boolean) => void;
	onGone: () => void;
};

type LoadedTable = {
	data: SandboxTableData | null;
	isMerged: boolean;
	version: number;
	values: SandboxInputRow | null;
};

type OpenDialog = 'paste' | 'generate' | 'copy';

const generatedCount = 20;
const copiedCount = 100;

const deleteNote = 'Rows that views have already written stay where they are.';

const SandboxTable: React.FC<SandboxTableProps> = (props) => {
	const {
		configName,
		id,
		table,
		engine,
		copyEngine,
		hasProjections,
		parameters,
		parameterValues,
		allowsRealData,
		maxRows,
		role,
		selection,
		drafts,
		version,
		isBusy,
		run,
		onDraftsChange,
		onParametersChange,
		onMessage,
		onReadError,
		onRead,
		onGone,
	} = props;
	const [loaded, setLoaded] = useState<LoadedTable | null>(null);
	const [isMerged, setMerged] = useState<boolean>(false);
	const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
	const [dialog, setDialog] = useState<OpenDialog | null>(null);
	const [reloads, setReloads] = useState<number>(0);
	const [isCopying, setCopying] = useState<boolean>(false);
	const [notice, setNotice] = useState<string | null>(null);

	const requested: number = version + reloads;
	const { typed, applied }: ParameterValues = parameterValues ?? {
		typed: composeStartValues(parameters),
		applied: null,
	};
	const needsValues: boolean = parameters.length > 0 && applied === null;
	const isLoading: boolean =
		!needsValues && (loaded?.version !== requested || loaded.isMerged !== isMerged || loaded.values !== applied);

	useEffect(() => {
		if (needsValues) {
			return;
		}

		let isOutdated = false;

		readSandboxTable(id, table, isMerged, serializeValues(applied))
			.catch((error: unknown): ReadSandboxResult => {
				console.error(`Failed to read "${table}" in the sandbox:`, error);

				return { ok: false, error: 'An unexpected error occurred.', gone: false };
			})
			.then((result) => {
				if (isOutdated) {
					return;
				}

				if (!result.ok && result.gone) {
					onGone();
					return;
				}

				if (!result.ok) {
					onReadError(result.error);
				}

				onRead(result.ok && result.data.hasMore);

				setLoaded({ data: result.ok ? result.data : null, isMerged, version: requested, values: applied });
				setSelected(new Set());
			});

		return () => {
			isOutdated = true;
		};
	}, [id, table, isMerged, requested, needsValues, applied, onGone, onReadError, onRead]);

	const data: SandboxTableData | null = loaded?.data ?? null;
	const rows: readonly SandboxCell[][] = data?.rows ?? [];
	const isEditable: boolean = data?.canInsert ?? false;
	const isView: boolean = isViewRole(role);
	const isReadOnly: boolean = !isView && data !== null && !data.canInsert;
	const isLocked: boolean = isBusy || isLoading;
	const missingValues: string[] = listMissingValues(parameters, typed);

	const applyValues = (): void => {
		if (isLocked || missingValues.length > 0) {
			return;
		}

		const values: SandboxInputRow = { ...typed };

		onMessage();
		onParametersChange({ typed: values, applied: values });
	};

	const selectedRows: number[] = Array.from(selected)
		.filter((index) => index < rows.length)
		.sort((a, b) => a - b);
	const selectedDrafts: Set<SandboxDraft> = new Set(drafts.filter((_, index) => selected.has(rows.length + index)));
	const rowIds: string[] | null = data?.rowIds ?? null;
	const selectedIds: string[] = rowIds ? selectedRows.map((index) => rowIds[index]) : [];
	const hasSelection: boolean = selectedRows.length > 0 || selectedDrafts.size > 0;
	const hasOnlyDrafts: boolean = selectedRows.length === 0 && selectedDrafts.size > 0;
	const canDelete: boolean = hasOnlyDrafts || selectedIds.length > 0;
	const canCopy: boolean = rows.length > 0 && (!hasSelection || selectedIds.length > 0);

	const isFull: boolean = drafts.length >= maxRows;
	const draftLimit = `The sandbox allows ${countRows(maxRows)} waiting to be saved. Save or cancel some to add more.`;

	const addRows = (added: readonly SandboxInputRow[], kept: readonly SandboxDraft[] = drafts): void => {
		const firstKey: number = (drafts[drafts.length - 1]?.key ?? -1) + 1;

		onDraftsChange([...kept, ...added.map((cells, index): SandboxDraft => ({ key: firstKey + index, cells }))]);
	};

	const reportLeftOut = (added: number, wanted: number): void => {
		if (added < wanted) {
			const count = `${added.toLocaleString('en-US')} of ${countRows(wanted)}`;

			onMessage({ severity: 'warning', paragraphs: [`Only ${count} added. ${draftLimit}`] });
		}
	};

	const changeDraft = (key: number, changes: SandboxDraftChanges): void => {
		onDraftsChange(
			drafts.map((draft) => {
				if (draft.key !== key) {
					return draft;
				}

				const cells: [string, SandboxCell | undefined][] = Object.entries({ ...draft.cells, ...changes });

				return {
					...draft,
					cells: Object.fromEntries(cells.filter((cell): cell is [string, SandboxCell] => cell[1] !== undefined)),
				};
			}),
		);
	};

	const toggleDraft = (key: number, isOpen: boolean): void => {
		onDraftsChange(drafts.map((draft) => (draft.key === key ? { ...draft, isOpen } : draft)));
	};

	const duplicate = (): void => {
		const copied: { name: string; index: number }[] = (data?.columns ?? [])
			.map((column, index) => ({ ...column, index }))
			.filter((column) => column.editable && column.kind !== 'EPHEMERAL');

		const duplicates: SandboxInputRow[] = [
			...selectedRows.map((row) => Object.fromEntries(copied.map(({ name, index }) => [name, rows[row][index]]))),
			...Array.from(selectedDrafts, (draft) => draft.cells),
		];
		const added: SandboxInputRow[] = duplicates.slice(0, maxRows - drafts.length);

		addRows(added);
		reportLeftOut(added.length, duplicates.length);
	};

	const remove = async (): Promise<void> => {
		if (!isEditable || !canDelete || isLocked) {
			return;
		}

		if (selectedDrafts.size > 0) {
			onDraftsChange(drafts.filter((draft) => !selectedDrafts.has(draft)));
			setSelected(new Set(selectedRows));
		}

		if (selectedIds.length === 0) {
			return;
		}

		const result = await run(() => deleteSandboxRows(id, table, { rowIds: selectedIds.join(',') }));

		if (result) {
			onMessage(...composeOutcome(`${countRows(selectedIds.length)} deleted. ${deleteNote}`, result.reloadFailures));
		}
	};

	const clear = async (tables: string[]): Promise<void> => {
		const result = await run(() => clearSandboxTables(id, tables));

		if (result && result.reloadFailures.length > 0) {
			onMessage({ severity: 'warning', paragraphs: result.reloadFailures });
		}
	};

	const paste = async (text: string): Promise<void> => {
		if (!isEditable || isBusy) {
			return;
		}

		const lines: TransferLines = splitTransferText(text);

		if (!lines.ok || lines.rows.length === 0) {
			onMessage({ severity: 'error', paragraphs: [lines.ok ? 'There are no rows to insert.' : lines.error] });
			return;
		}

		const sent: string[] = lines.rows.slice(0, maxRows);
		const rowsText: string = composeTransferText(lines.header, sent);

		if (new Blob([JSON.stringify(rowsText)]).size > maxRequestBytes) {
			onMessage({ severity: 'error', paragraphs: ['Nothing was pasted: the rows are larger than 5 MB.'] });
			return;
		}

		const result = await run(() => pasteSandboxRows(id, table, { rows: rowsText }));

		if (!result) {
			return;
		}

		const dropped: number = lines.rows.length - sent.length;
		const left: string = dropped > 0 ? ` ${countRows(dropped)} dropped because of the row limit.` : '';
		const done = `${countRows(sent.length)} inserted.${left}`;
		const unprocessed: string[] = result.viewFailure ? [`No view processed the rows. ${result.viewFailure}`] : [];

		onMessage(...composeOutcome(done, [...unprocessed, ...result.reloadFailures]));
	};

	const pasteFromClipboard = async (): Promise<void> => {
		let text: string;

		try {
			text = await navigator.clipboard.readText();
		} catch {
			setDialog('paste');
			return;
		}

		await paste(text);
	};

	const copy = async (): Promise<void> => {
		if (isCopying) {
			return;
		}

		setCopying(true);

		try {
			const result: CopyTextResult = await copySandboxText(
				id,
				table,
				hasSelection ? { rowIds: selectedIds.join(',') } : null,
				serializeValues(applied),
			);

			if (!result.ok) {
				if (result.gone) {
					onGone();
				} else {
					onMessage({ severity: 'error', paragraphs: [result.error] });
				}

				return;
			}

			const lines: TransferLines = splitTransferText(result.rows);

			if (!lines.ok) {
				throw new Error(lines.error);
			}

			const leftOut: string = selectedDrafts.size > 0 ? ' Rows that are not saved were left out.' : '';

			await writeClipboard(result.rows);
			setNotice(`${countRows(lines.rows.length)} copied to the clipboard as ${transferFormat}.${leftOut}`);
		} catch (error) {
			console.error(`Failed to copy the rows of "${table}":`, error);
			onMessage({ severity: 'error', paragraphs: ['The rows could not be copied to the clipboard.'] });
		} finally {
			setCopying(false);
		}
	};

	const deselectOnEscape = (event: React.KeyboardEvent): void => {
		const isInOverlay: boolean = event.target instanceof Element && event.target.closest('.MuiModal-root') !== null;

		if (event.key === 'Escape' && !isInOverlay) {
			setSelected(new Set());
		}
	};

	const closeDialog = (): void => setDialog(null);

	const generate = (faker: Faker, count: number): void => {
		closeDialog();

		if (data) {
			const fitting: number = Math.min(count, maxRows - drafts.length);

			addRows(composeFakeRows(faker, data.columns, fitting, rows.length + drafts.length + 1));
			reportLeftOut(fitting, count);
		}
	};

	const copyRows = async (count: number): Promise<void> => {
		closeDialog();

		const result = await run(() => copySandboxRows(configName, id, table, count));

		if (result && result.problems.length > 0) {
			onMessage({ severity: 'warning', paragraphs: result.problems });
		}
	};

	const copyChoices: PanelChoice[] = [
		{
			label: 'From source table…',
			disabled: !canCopyRows(engine),
			hint: canCopyRows(engine)
				? 'Copy rows from the real table into this sandbox copy'
				: `Reading a ${engine} table consumes its messages, so its rows cannot be copied`,
			run: () => setDialog('copy'),
		},
	];

	const clearChoices: PanelChoice[] = [
		...(isView
			? []
			: [
					{
						label: 'This table',
						disabled: isReadOnly || role === 'buffer',
						hint: role === 'buffer' ? 'A Buffer table keeps no rows here: clear the table it writes into' : undefined,
						run: () => clear([table]),
					},
					{
						label: 'This table and everything after it',
						run: () => clear(findDownstream(selection, table)),
					},
				]),
		{
			label: 'The whole sandbox',
			run: () => clear([...(selection.lineages.get(table) ?? [])]),
		},
	];

	return (
		<div onKeyDown={deselectOnEscape} style={{ display: 'contents' }}>
			<div
				role="toolbar"
				aria-label="sandbox-actions"
				style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 2, padding: '4px 8px', flexShrink: 0 }}
			>
				{isEditable && (
					<>
						<PanelButton label="Row" icon={AddIcon} disabled={isBusy || isFull} onClick={() => addRows([{}])} />
						<PanelButton
							label="Duplicate"
							icon={ContentCopyIcon}
							disabled={isBusy || isFull || selected.size === 0}
							onClick={duplicate}
						/>
						<PanelButton
							label="Delete"
							icon={DeleteOutlineIcon}
							disabled={isLocked || !canDelete}
							hint={describeDelete(
								data !== null && data.rowIds === null && !hasOnlyDrafts,
								isMerged,
								copyEngine,
								hasProjections,
							)}
							onClick={remove}
						/>
						<PanelButton
							label="Save"
							icon={SaveIcon}
							disabled={isBusy || drafts.length === 0}
							isHighlighted={drafts.length > 0}
							onClick={props.onSave}
						/>
						<PanelButton
							label="Cancel"
							icon={CloseIcon}
							disabled={isBusy || drafts.length === 0}
							onClick={() => onDraftsChange([])}
						/>
						<PanelSeparator />
					</>
				)}

				{parameters.length > 0 && (
					<>
						<PanelButton
							label="Show rows"
							icon={PlayArrowIcon}
							disabled={isLocked || missingValues.length > 0}
							isHighlighted={typed !== applied}
							hint={
								missingValues.length > 0
									? `Enter a value first: ${missingValues.join(', ')}`
									: 'Read the view with the values below (Enter)'
							}
							onClick={applyValues}
						/>
						<PanelSeparator />
					</>
				)}

				<PanelButton
					label="Copy"
					icon={CopyAllIcon}
					disabled={isLocked || !canCopy}
					hint={describeCopy(data, hasSelection, hasOnlyDrafts, isMerged, maxRows)}
					onClick={copy}
				/>

				{isEditable && (
					<>
						<PanelButton
							label="Paste"
							icon={ContentPasteIcon}
							disabled={isBusy}
							hint={`Insert rows from the clipboard, given as\n${transferFormat} (Ctrl+V)`}
							onClick={pasteFromClipboard}
						/>
						<PanelButton
							label="Generate"
							icon={AutoAwesomeIcon}
							disabled={isBusy || isFull}
							hint="Add rows with fake values"
							onClick={() => setDialog('generate')}
						/>
						<PanelMenu
							label="Import"
							icon={DownloadIcon}
							disabled={isBusy || !allowsRealData}
							hint={allowsRealData ? undefined : 'Copying real rows is turned off in the ch-flow config'}
							choices={copyChoices}
						/>
						<PanelSeparator />
					</>
				)}

				{data?.canMerge && (
					<PanelButton
						label="Merged"
						icon={CallMergeIcon}
						disabled={isBusy}
						isPressed={isMerged}
						hint="Show the rows as they will be after ClickHouse merges them using FINAL"
						onClick={() => setMerged(!isMerged)}
					/>
				)}

				<PanelButton
					label="Reload"
					icon={RefreshIcon}
					disabled={isLocked || needsValues}
					onClick={() => {
						onMessage();
						setReloads(reloads + 1);
					}}
				/>
				<PanelMenu label="Clear" icon={LayersClearIcon} disabled={isBusy} choices={clearChoices} />
			</div>

			{parameters.length > 0 && (
				<ReadOnlyContext.Provider value={isLocked}>
					<SandboxParameters
						parameters={parameters}
						values={typed}
						isOpen={props.areParametersOpen}
						onChange={(values) => onParametersChange({ typed: values, applied })}
						onEnter={applyValues}
						onToggle={props.onParametersToggle}
					/>
				</ReadOnlyContext.Provider>
			)}

			{data?.hint && <div style={{ padding: '4px 16px', fontSize: 13, color: '#555' }}>{data.hint}</div>}

			{data ? (
				<ReadOnlyContext.Provider value={isBusy}>
					<SandboxGrid
						columns={data.columns}
						rows={rows}
						drafts={drafts}
						selected={selected}
						height={props.height}
						pickedColumn={props.pickedColumn}
						onSelectedChange={setSelected}
						onDraftChange={changeDraft}
						onDraftToggle={toggleDraft}
						onPaste={paste}
						onDelete={remove}
					/>
				</ReadOnlyContext.Provider>
			) : (
				<div
					style={{
						flex: 1,
						display: 'flex',
						alignItems: 'center',
						justifyContent: 'center',
						minHeight: 0,
						overflow: 'hidden',
					}}
				>
					{isLoading && <CircularProgress size={24} aria-label="Loading rows" style={{ color: '#000' }} />}
					{needsValues && (
						<span style={{ fontSize: 13, color: '#555' }}>Enter the parameters and press Show rows.</span>
					)}
				</div>
			)}

			<div
				aria-label="sandbox-status"
				style={{
					display: 'flex',
					alignItems: 'center',
					gap: 12,
					flexShrink: 0,
					padding: '3px 16px',
					borderTop: '1px solid #e0e0e0',
					fontSize: 12,
					lineHeight: 1.5,
					color: '#555',
				}}
			>
				{data && !data.hint && <span>{countRows(rows.length)}</span>}
				{hasSelection && <span>{selectedRows.length + selectedDrafts.size} selected</span>}
				{drafts.length > 0 && <span style={{ color: '#8a6d00' }}>{drafts.length} not saved</span>}
				{(isBusy || isCopying || (isLoading && data)) && (
					<CircularProgress size={12} color="inherit" aria-label="Working" style={{ marginLeft: 'auto' }} />
				)}
			</div>

			<Snackbar
				open={notice !== null}
				message={notice}
				autoHideDuration={5000}
				anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
				onClose={() => setNotice(null)}
			/>

			{dialog === 'paste' && (
				<PasteDialog
					table={table}
					onClose={closeDialog}
					onAdd={(text) => {
						closeDialog();
						paste(text);
					}}
				/>
			)}

			{dialog === 'generate' && (
				<GenerateDialog
					table={table}
					initialCount={Math.min(generatedCount, maxRows)}
					maxCount={maxRows}
					onClose={closeDialog}
					onGenerate={generate}
				/>
			)}

			{dialog === 'copy' && (
				<RowCountDialog
					title={`Copy real rows into ${table}`}
					description="The rows are saved in the sandbox right away, and the views process them."
					confirmLabel="Copy"
					initialCount={Math.min(copiedCount, maxRows)}
					maxCount={maxRows}
					onClose={closeDialog}
					onConfirm={copyRows}
				/>
			)}
		</div>
	);
};

function serializeValues(values: SandboxInputRow | null): SerializedValues | null {
	return values && { values: JSON.stringify(values) };
}

function describeDelete(
	cannotIdentify: boolean,
	isMerged: boolean,
	engine: string,
	hasProjections: boolean,
): string | undefined {
	if (!cannotIdentify) {
		return undefined;
	}

	if (isMerged) {
		return 'Turn off Merged to delete single rows';
	}

	if (engine === 'Buffer') {
		return 'A Buffer table keeps no rows here: delete them in the table it writes into';
	}

	if (!engine.endsWith('MergeTree')) {
		return `Single rows of a ${engine} table cannot be deleted: use Clear to remove all of them`;
	}

	const scope: string = hasProjections ? ' of a table with projections' : '';

	return `This version of ClickHouse cannot delete single rows${scope}: use Clear to remove all of them`;
}

function describeCopy(
	data: SandboxTableData | null,
	hasSelection: boolean,
	hasOnlyDrafts: boolean,
	isMerged: boolean,
	maxRows: number,
): string {
	const format = `except computed columns, as\n${transferFormat}`;

	if (data === null || data.rows.length === 0) {
		return 'Nothing to copy: no rows were loaded';
	}

	if (!hasSelection) {
		return `Copy the whole table (up to ${countRows(maxRows)}), ${format}`;
	}

	if (data.rowIds !== null) {
		return hasOnlyDrafts ? 'Save the new rows to copy them' : `Copy the selected rows, ${format}`;
	}

	return isMerged
		? 'Turn off Merged to copy selected rows'
		: 'Only the whole table can be copied here: press Esc to deselect the rows';
}

export function countRows(count: number): string {
	return `${count.toLocaleString('en-US')} ${count === 1 ? 'row' : 'rows'}`;
}

export default SandboxTable;
