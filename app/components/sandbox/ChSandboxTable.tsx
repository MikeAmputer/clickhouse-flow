import React, { useEffect, useState } from 'react';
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
} from '../../sandbox/actions';
import {
	canCopyRows,
	findDownstream,
	findLookups,
	isViewRole,
	type SandboxRole,
	type SandboxSelection,
} from '../../sandbox/selection';
import type { SandboxCell, SandboxInputRow, SandboxTableData } from '../../sandbox/session';
import { generateRows } from '../../sandbox/fakeRows';
import { writeClipboard } from '../../sandbox/clipboard';
import {
	composeTransferText,
	maxRequestBytes,
	splitTransferText,
	transferFormat,
	type TransferLines,
} from '../../sandbox/transfer';
import { PasteDialog, RowCountDialog } from './ChSandboxDialogs';
import ChSandboxGrid, { type SandboxDraft, type SandboxDraftChanges } from './ChSandboxGrid';
import { PanelButton, PanelMenu, PanelSeparator, type PanelChoice } from './ChSandboxToolbar';

export type SandboxMessage = {
	severity: 'error' | 'warning' | 'info';
	paragraphs: string[];
};

export function composeOutcome(done: string, failures: string[]): SandboxMessage[] {
	const success: SandboxMessage = { severity: 'info', paragraphs: [done] };

	return failures.length > 0 ? [success, { severity: 'warning', paragraphs: failures }] : [success];
}

export type RunInSandbox = <T extends { ok: true }>(action: () => Promise<T | SandboxFailure>) => Promise<T | null>;

export type ChSandboxTableProps = {
	configName: string;
	id: string;
	table: string;
	engine: string;
	copyEngine: string;
	hasProjections: boolean;
	allowsRealData: boolean;
	maxRows: number;
	role: SandboxRole;
	selection: SandboxSelection;
	height: number;
	drafts: readonly SandboxDraft[];
	version: number;
	isBusy: boolean;
	run: RunInSandbox;
	onDraftsChange: (drafts: SandboxDraft[]) => void;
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
};

type OpenDialog = 'paste' | 'generate' | 'copy' | 'copy-lookups';

const generatedCount: number = 20;
const copiedCount: number = 100;

const deleteNote = 'Rows that views have already written stay where they are.';

const ChSandboxTable: React.FC<ChSandboxTableProps> = (props) => {
	const {
		configName,
		id,
		table,
		engine,
		copyEngine,
		hasProjections,
		allowsRealData,
		maxRows,
		role,
		selection,
		drafts,
		version,
		isBusy,
		run,
		onDraftsChange,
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
	const isLoading: boolean = loaded?.version !== requested || loaded.isMerged !== isMerged;

	useEffect(() => {
		let isOutdated: boolean = false;

		readSandboxTable(id, table, isMerged)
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

				setLoaded({ data: result.ok ? result.data : null, isMerged, version: requested });
				setSelected(new Set());
			});

		return () => {
			isOutdated = true;
		};
	}, [id, table, isMerged, requested, onGone, onReadError, onRead]);

	const data: SandboxTableData | null = loaded?.data ?? null;
	const rows: readonly SandboxCell[][] = data?.rows ?? [];
	const isEditable: boolean = data?.canInsert ?? false;
	const isView: boolean = isViewRole(role);
	const isReadOnly: boolean = !isView && data !== null && !data.canInsert;
	const isLocked: boolean = isBusy || isLoading;

	const selectedRows: number[] = Array.from(selected)
		.filter((index) => index < rows.length)
		.sort((a, b) => a - b);
	const selectedDrafts: Set<SandboxDraft> = new Set(drafts.filter((_, index) => selected.has(rows.length + index)));
	const hasOnlyDrafts: boolean = selectedRows.length === 0 && selectedDrafts.size > 0;
	const canDelete: boolean = hasOnlyDrafts || (selectedRows.length > 0 && data?.rowIds != null);

	const isFull: boolean = drafts.length >= maxRows;
	const draftLimit: string = `The sandbox allows ${countRows(maxRows)} waiting to be saved. Save or cancel some to add more.`;

	const addRows = (added: readonly SandboxInputRow[], kept: readonly SandboxDraft[] = drafts): void => {
		const firstKey: number = (drafts[drafts.length - 1]?.key ?? -1) + 1;

		onDraftsChange([...kept, ...added.map((cells, index): SandboxDraft => ({ key: firstKey + index, cells }))]);
	};

	const reportLeftOut = (added: number, wanted: number): void => {
		if (added < wanted) {
			const count: string = `${added.toLocaleString('en-US')} of ${countRows(wanted)}`;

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

		const rowIds: string[] = selectedRows.map((index) => (data?.rowIds as string[])[index]);

		if (selectedDrafts.size > 0) {
			onDraftsChange(drafts.filter((draft) => !selectedDrafts.has(draft)));
			setSelected(new Set(selectedRows));
		}

		if (rowIds.length === 0) {
			return;
		}

		const result = await run(() => deleteSandboxRows(id, table, { rowIds: rowIds.join(',') }));

		if (result) {
			onMessage(...composeOutcome(`${countRows(rowIds.length)} deleted. ${deleteNote}`, result.reloadFailures));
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
			onMessage({ severity: 'error', paragraphs: ['Nothing was pasted: the rows are larger than 50 MB.'] });
			return;
		}

		const result = await run(() => pasteSandboxRows(id, table, { rows: rowsText }));

		if (!result) {
			return;
		}

		const dropped: number = lines.rows.length - sent.length;
		const left: string = dropped > 0 ? ` ${countRows(dropped)} dropped because of the row limit.` : '';
		const done: string = `${countRows(sent.length)} inserted.${left}`;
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
		setCopying(true);

		try {
			const result: CopyTextResult = await copySandboxText(id, table);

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

			await writeClipboard(result.rows);
			setNotice(`${countRows(lines.rows.length)} copied to the clipboard as ${transferFormat}.`);
		} catch (error) {
			console.error(`Failed to copy the rows of "${table}":`, error);
			onMessage({ severity: 'error', paragraphs: ['The rows could not be copied to the clipboard.'] });
		} finally {
			setCopying(false);
		}
	};

	const closeDialog = (): void => setDialog(null);

	const generate = async (count: number): Promise<void> => {
		closeDialog();

		if (data) {
			const fitting: number = Math.min(count, maxRows - drafts.length);

			addRows(await generateRows(data.columns, fitting, rows.length + drafts.length + 1));
			reportLeftOut(fitting, count);
		}
	};

	const copyRows = async (tables: string[], count: number, reportsPartialCopies: boolean): Promise<void> => {
		closeDialog();

		const result = await run(() => copySandboxRows(configName, id, tables, count, reportsPartialCopies));

		if (result && result.problems.length > 0) {
			onMessage({ severity: 'warning', paragraphs: result.problems });
		}
	};

	const lookups: string[] = findLookups(selection, selection.lineages.get(table) ?? []);

	const copyChoices: PanelChoice[] = [
		{
			label: canCopyRows(engine) ? 'Into this table…' : `Not possible for ${engine}: reading consumes its messages`,
			disabled: !canCopyRows(engine),
			run: () => setDialog('copy'),
		},
		{
			label: 'Fill lookups…',
			disabled: lookups.length === 0,
			hint:
				lookups.length === 0
					? 'Copies real rows into the tables and dictionaries that views only look up. This lineage has none.'
					: 'Copy real rows into the tables and dictionaries that views only look up, so that your rows find something to join.',
			run: () => setDialog('copy-lookups'),
		},
	];

	const clearChoices: PanelChoice[] = [
		...(isView
			? []
			: [
					{
						label: 'This table',
						disabled: isReadOnly,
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
		<>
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
						<PanelButton
							label="Paste"
							icon={ContentPasteIcon}
							disabled={isBusy}
							hint={`Insert rows from the clipboard, given as ${transferFormat}. Ctrl+V in the table does the same.`}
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
							label="Copy from real"
							icon={DownloadIcon}
							disabled={isBusy || !allowsRealData}
							hint={allowsRealData ? undefined : 'Copying real rows is turned off in the ch-flow config.'}
							choices={copyChoices}
						/>
						<PanelSeparator />
					</>
				)}

				<PanelButton
					label="Copy"
					icon={CopyAllIcon}
					disabled={isLocked || isCopying || !data || data.hint !== null}
					hint={`Copy up to ${countRows(maxRows)} as ${transferFormat}, in no guaranteed order. Computed columns (MATERIALIZED, ALIAS, EPHEMERAL) and AggregateFunction columns are not copied.`}
					onClick={copy}
				/>

				{data?.canMerge && (
					<PanelButton
						label="Merged"
						icon={CallMergeIcon}
						disabled={isBusy}
						isPressed={isMerged}
						hint="Show the rows as they will be after ClickHouse merges them (FINAL)"
						onClick={() => setMerged(!isMerged)}
					/>
				)}

				<PanelButton
					label="Reload"
					icon={RefreshIcon}
					disabled={isLocked}
					onClick={() => {
						onMessage();
						setReloads(reloads + 1);
					}}
				/>
				<PanelMenu label="Clear" icon={LayersClearIcon} disabled={isBusy} choices={clearChoices} />
			</div>

			{data?.hint && <div style={{ padding: '4px 16px', fontSize: 13, color: '#555' }}>{data.hint}</div>}

			{data ? (
				<ChSandboxGrid
					columns={data.columns}
					rows={rows}
					drafts={drafts}
					selected={selected}
					height={props.height}
					onSelectedChange={setSelected}
					onDraftChange={changeDraft}
					onDraftToggle={toggleDraft}
					onPaste={paste}
					onDelete={remove}
				/>
			) : (
				<div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
					{isLoading && <CircularProgress size={24} aria-label="Loading rows" style={{ color: '#000' }} />}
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
				{selected.size > 0 && <span>{selected.size} selected</span>}
				{drafts.length > 0 && <span style={{ color: '#8a6d00' }}>{drafts.length} not saved</span>}
				{(isBusy || (isLoading && data)) && (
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
				<RowCountDialog
					title={`Generate rows for ${table}`}
					description="Values are chosen by the name and type of each column. You can change them before you save the rows."
					confirmLabel="Generate"
					initialCount={Math.min(generatedCount, maxRows)}
					maxCount={maxRows}
					onClose={closeDialog}
					onConfirm={generate}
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
					onConfirm={(count) => copyRows([table], count, false)}
				/>
			)}

			{dialog === 'copy-lookups' && (
				<RowCountDialog
					title="Fill lookups with real rows"
					description={`These tables and dictionaries are only looked up by views: ${lookups.join(', ')}.`}
					confirmLabel="Copy"
					initialCount={maxRows}
					maxCount={maxRows}
					onClose={closeDialog}
					onConfirm={(count) => copyRows(lookups, count, true)}
				/>
			)}
		</>
	);
};

function describeDelete(cannotIdentify: boolean, isMerged: boolean, engine: string, hasProjections: boolean): string {
	if (!cannotIdentify) {
		return deleteNote;
	}

	if (isMerged) {
		return 'Turn off Merged to delete single rows.';
	}

	if (!engine.endsWith('MergeTree')) {
		return `Single rows of a ${engine} table cannot be deleted. Use Clear to remove all of them.`;
	}

	const scope: string = hasProjections ? ' of a table with projections' : '';

	return `This version of ClickHouse cannot delete single rows${scope}. Use Clear to remove all of them.`;
}

export function countRows(count: number): string {
	return `${count.toLocaleString('en-US')} ${count === 1 ? 'row' : 'rows'}`;
}

export default ChSandboxTable;
