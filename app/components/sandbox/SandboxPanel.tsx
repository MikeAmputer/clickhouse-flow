import React, { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { Alert, Button, CircularProgress, Dialog } from '@mui/material';
import type { ColumnRef } from '../../schema/columnLineage';
import type { ViewParameter } from '../../schema/definition';
import { insertSandboxRows, type SandboxFailure } from '../../sandbox/actions';
import {
	findSandboxObject,
	findViewTarget,
	isUnsupportedView,
	type SandboxRole,
	type SandboxSelection,
} from '../../sandbox/selection';
import { maxRequestBytes } from '../../sandbox/transfer';
import type { SandboxObject } from '../../sandbox/session';
import type { ActiveSandbox } from '../../sandbox/useSandbox';
import { formatDefinition } from '../DiffPanel';
import type { SandboxDraft } from './SandboxGrid';
import SandboxMaterializedView from './SandboxMaterializedView';
import SandboxTable, {
	composeOutcome,
	countRows,
	type ParameterValues,
	type RunInSandbox,
	type SandboxMessage,
} from './SandboxTable';
import { PanelSeparator, dialogButtonStyle } from './SandboxToolbar';
import type { TableProps } from '../TableCard';

export type SandboxPanelProps = {
	configName: string;
	allowsRealData: boolean;
	maxRows: number;
	sandbox: ActiveSandbox;
	selection: SandboxSelection;
	tables: ReadonlyMap<string, TableProps>;
	pickedColumn: ColumnRef | null;
	onSelect: (table: string) => void;
	onReopen: () => void;
};

type PanelTab = 'Data' | 'Definition';

type TableDrafts = {
	table: string;
	rows: SandboxDraft[];
};

type ShownMessages = {
	selected: string;
	messages: SandboxMessage[];
};

const noParameters: readonly ViewParameter[] = [];
const panelTabs: readonly PanelTab[] = ['Data', 'Definition'];
const initialHeight = 320;
const minHeight = 140;
const reservedForCanvas = 140;
const tooLargeToSave = 'These rows are larger than 5 MB, which is too much to save at once. Save them in several parts';

const headerStyle: CSSProperties = {
	display: 'flex',
	alignItems: 'stretch',
	flexShrink: 0,
	minHeight: 32,
	borderBottom: '1px solid #e0e0e0',
	backgroundColor: '#f0f0f0',
};

const tableInfoStyle: CSSProperties = {
	display: 'flex',
	alignItems: 'baseline',
	alignContent: 'center',
	flexWrap: 'wrap',
	gap: '0 10px',
	minWidth: 0,
	padding: '4px 16px',
	backgroundColor: '#383838',
	color: '#fff',
	lineHeight: '20px',
};

const tabStyle: CSSProperties = {
	padding: '2px 16px 0',
	borderBottom: '2px solid transparent',
	color: '#555',
	fontSize: 13,
	cursor: 'pointer',
};

const alertStyle = {
	padding: '0 12px',
	overflowWrap: 'anywhere',
	flexShrink: 0,
	borderRadius: 0,
	'.ch-sandbox-alert + &': { borderTop: '1px solid rgba(0, 0, 0, 0.25)' },
} as const;

const selectedTabStyle: CSSProperties = {
	borderBottom: '2px solid #1976d2',
	backgroundColor: '#fff',
	color: '#1976d2',
};

const SandboxPanel: React.FC<SandboxPanelProps> = (props) => {
	const { sandbox, onReopen } = props;
	const [height, setHeight] = useState<number>(initialHeight);

	const resize = (event: React.PointerEvent): void => {
		if (event.currentTarget.hasPointerCapture(event.pointerId)) {
			const wanted: number = window.innerHeight - event.clientY;

			setHeight(Math.max(minHeight, Math.min(window.innerHeight - reservedForCanvas, wanted)));
		}
	};

	return (
		<section
			className="nokey"
			aria-label="ch-sandbox"
			style={{
				position: 'relative',
				zIndex: 6,
				display: 'flex',
				flexDirection: 'column',
				flexShrink: 0,
				height,
				backgroundColor: '#fff',
				color: '#000',
				boxShadow: '0 -2px 10px rgba(0, 0, 0, 0.2)',
			}}
		>
			<div
				role="separator"
				aria-orientation="horizontal"
				aria-label="Resize the sandbox"
				onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
				onPointerMove={resize}
				style={{ height: 6, flexShrink: 0, cursor: 'row-resize', backgroundColor: '#383838', touchAction: 'none' }}
			/>

			{sandbox.id !== null ? (
				<SandboxTables key={sandbox.id} {...props} id={sandbox.id} height={height} />
			) : sandbox.error !== null ? (
				<Placeholder>
					<Alert severity="error">{sandbox.error}</Alert>
					<Button onClick={onReopen} style={dialogButtonStyle}>
						Try again
					</Button>
				</Placeholder>
			) : (
				<Placeholder>
					<CircularProgress size={24} aria-label="Creating the sandbox" style={{ color: '#000' }} />
					<span>Creating empty copies of the tables and views…</span>
				</Placeholder>
			)}
		</section>
	);
};

type SandboxTablesProps = SandboxPanelProps & {
	id: string;
	height: number;
};

const SandboxTables: React.FC<SandboxTablesProps> = (props) => {
	const { id, sandbox, selection, tables, pickedColumn, height, allowsRealData, maxRows, onSelect, onReopen } = props;
	const [drafts, setDrafts] = useState<TableDrafts>({ table: sandbox.selected, rows: [] });
	const [parameterValues, setParameterValues] = useState<ReadonlyMap<string, ParameterValues>>(new Map());
	const [closedParameters, setClosedParameters] = useState<ReadonlySet<string>>(new Set());
	const [shownMessages, setShownMessages] = useState<ShownMessages | null>(null);
	const [cutOffTable, setCutOffTable] = useState<string | null>(null);
	const [isBusy, setBusy] = useState<boolean>(false);
	const [isGone, setGone] = useState<boolean>(false);
	const [version, setVersion] = useState<number>(0);
	const [tab, setTab] = useState<PanelTab>('Data');

	const selected: string = sandbox.selected;
	const current: string = drafts.rows.length > 0 ? drafts.table : selected;
	const table: TableProps | undefined = tables.get(current);
	const title: string = table?.presentationName ?? current;
	const stored: string = findSandboxObject(selection, current) ?? current;
	const role: SandboxRole | undefined = selection.roles.get(stored);
	const object: SandboxObject | undefined = sandbox.objects.get(stored);
	const shown: SandboxObject | undefined = sandbox.objects.get(current);
	const problem: string | null = role
		? (object?.problem ?? null)
		: describeLeftOut(selection, current, table?.engine ?? '');
	const messages: SandboxMessage[] = shownMessages?.selected === selected ? shownMessages.messages : [];
	const cutOffWarning: SandboxMessage | null =
		cutOffTable === selected
			? {
					severity: 'warning',
					paragraphs: [
						`There are more rows in the table than the sandbox shows at once (${countRows(maxRows)}). ClickHouse may return rows in a different order, so some that you expect can be missing.`,
					],
				}
			: null;
	const isMaterialized: boolean = role === 'materialized-view' || role === 'refreshable-view';
	const target: string | null = isMaterialized ? findViewTarget(selection, stored) : null;

	const latestSelected = useRef<string>(selected);

	useEffect(() => {
		latestSelected.current = selected;
	}, [selected]);

	const onMessage = useCallback((...next: SandboxMessage[]): void => {
		setShownMessages({ selected: latestSelected.current, messages: next });
	}, []);
	const onReadError = useCallback((error: string): void => {
		setShownMessages((latest) => {
			const selected: string = latestSelected.current;
			const kept: SandboxMessage[] =
				latest?.selected === selected ? latest.messages.filter(({ paragraphs }) => paragraphs[0] !== error) : [];

			return { selected, messages: [...kept, { severity: 'error', paragraphs: [error] }] };
		});
	}, []);
	const onRead = useCallback((hasMore: boolean): void => {
		setCutOffTable(hasMore ? latestSelected.current : null);
	}, []);
	const dismiss = (dismissed: SandboxMessage): void => {
		if (dismissed === cutOffWarning) {
			setCutOffTable(null);
			return;
		}

		setShownMessages((latest) => latest && { ...latest, messages: latest.messages.filter((m) => m !== dismissed) });
	};
	const onGone = useCallback((): void => setGone(true), []);

	const run: RunInSandbox = async (action) => {
		setBusy(true);
		setShownMessages(null);

		const result = await action().catch((error: unknown): SandboxFailure => {
			console.error('An action in the sandbox failed:', error);

			return { ok: false, error: 'An unexpected error occurred.', gone: false };
		});

		setBusy(false);

		if (!result.ok && result.gone) {
			setGone(true);
			return null;
		}

		setVersion((latest) => latest + 1);

		if (!result.ok) {
			setShownMessages({ selected: current, messages: [{ severity: 'error', paragraphs: [result.error] }] });
			return null;
		}

		return result;
	};

	const save = async (): Promise<void> => {
		const { table: target, rows } = drafts;
		const serialized: string = JSON.stringify(rows.map((draft) => draft.cells));

		if (new Blob([JSON.stringify(serialized)]).size > maxRequestBytes) {
			onSelect(target);
			const reason = `${tooLargeToSave}${allowsRealData ? ', or copy them from the real table' : ''}.`;

			setShownMessages({ selected: target, messages: [{ severity: 'error', paragraphs: [reason] }] });
			return;
		}

		const result = await run(() =>
			insertSandboxRows(id, findSandboxObject(selection, target) ?? target, { rows: serialized }),
		);

		if (!result) {
			onSelect(target);
			return;
		}

		setDrafts({ table: target, rows: [] });

		const { viewFailure, reloadFailures } = result;

		if (viewFailure) {
			const unprocessed = `The rows are saved in ${target}, but no view processed them. ${viewFailure}`;

			onMessage({ severity: 'warning', paragraphs: [unprocessed, ...reloadFailures] });
		} else if (reloadFailures.length > 0) {
			onMessage(...composeOutcome(`The rows are saved in ${target}.`, reloadFailures));
		}
	};

	if (isGone) {
		return (
			<Placeholder>
				<span>This sandbox no longer exists. Sandboxes are removed when they have not been used for a while.</span>
				<Button variant="contained" onClick={onReopen} style={dialogButtonStyle}>
					Open a new one
				</Button>
			</Placeholder>
		);
	}

	return (
		<>
			<div style={headerStyle}>
				<div style={tableInfoStyle}>
					<span style={{ fontWeight: 600, fontSize: 14, overflowWrap: 'anywhere' }}>{title}</span>
					{table && (
						<>
							<PanelSeparator style={{ alignSelf: 'center', margin: 0, backgroundColor: '#8a8a8a' }} />
							<span style={{ color: '#c4c4c4', fontSize: 12, fontStyle: 'italic', whiteSpace: 'nowrap' }}>
								{table.engine}
								{shown?.engine && ` → ${shown.engine}`}
							</span>
						</>
					)}
				</div>
				<div role="tablist" style={{ display: 'flex' }}>
					{panelTabs.map((name) => (
						<button
							key={name}
							role="tab"
							aria-selected={tab === name}
							onClick={() => setTab(name)}
							style={tab === name ? { ...tabStyle, ...selectedTabStyle } : tabStyle}
						>
							{name}
						</button>
					))}
				</div>
			</div>

			{shown?.warning && !problem && tab === 'Data' && (
				<Alert severity="warning" className="ch-sandbox-alert" sx={alertStyle}>
					{shown.warning}
				</Alert>
			)}

			{shown?.note && !problem && tab === 'Data' && (
				<Alert severity="info" className="ch-sandbox-alert" sx={alertStyle}>
					{shown.note}
				</Alert>
			)}

			{[...(cutOffWarning ? [cutOffWarning] : []), ...messages].map((message, index) => (
				<Alert
					key={index}
					severity={message.severity}
					onClose={() => dismiss(message)}
					className="ch-sandbox-alert"
					sx={{ ...alertStyle, whiteSpace: 'pre-wrap', maxHeight: 120, overflowY: 'auto' }}
				>
					{message.paragraphs.map((paragraph, position) => (
						<div key={position} style={{ marginTop: position > 0 ? 6 : 0 }}>
							{paragraph}
						</div>
					))}
				</Alert>
			))}

			{tab === 'Definition' && table && <Definition key={current} table={table} />}

			{tab === 'Data' && problem && (
				<Placeholder>{object?.isLooping ? <Alert severity="warning">{problem}</Alert> : problem}</Placeholder>
			)}

			{tab === 'Data' && !problem && target !== null && (
				<SandboxMaterializedView
					key={current}
					id={id}
					view={stored}
					isRefreshable={role === 'refreshable-view'}
					target={target}
					targetTitle={tables.get(target)?.presentationName ?? target}
					isBusy={isBusy}
					run={run}
					onSelect={onSelect}
					onMessage={onMessage}
				/>
			)}

			{tab === 'Data' && !problem && role && !isMaterialized && (
				<SandboxTable
					key={current}
					configName={props.configName}
					id={id}
					table={stored}
					engine={tables.get(stored)?.engine ?? ''}
					copyEngine={shown?.engine ?? tables.get(stored)?.engine ?? ''}
					hasProjections={Boolean(tables.get(stored)?.projections?.length)}
					parameters={tables.get(stored)?.parameters ?? noParameters}
					parameterValues={parameterValues.get(stored)}
					areParametersOpen={!closedParameters.has(stored)}
					allowsRealData={allowsRealData}
					maxRows={props.maxRows}
					role={role}
					selection={selection}
					height={height}
					pickedColumn={pickedColumn?.table === current ? pickedColumn.column : null}
					drafts={drafts.rows}
					version={version}
					isBusy={isBusy}
					run={run}
					onDraftsChange={(rows) => setDrafts({ table: current, rows })}
					onParametersChange={(values) => setParameterValues((all) => new Map(all).set(stored, values))}
					onParametersToggle={() =>
						setClosedParameters((closed) =>
							closed.has(stored)
								? new Set([...closed].filter((view) => view !== stored))
								: new Set([...closed, stored]),
						)
					}
					onSave={save}
					onMessage={onMessage}
					onReadError={onReadError}
					onRead={onRead}
					onGone={onGone}
				/>
			)}

			{current !== selected && !isBusy && (
				<Dialog open onClose={() => onSelect(current)} aria-labelledby="ch-unsaved-title">
					<div style={{ display: 'flex', flexDirection: 'column', gap: 16, padding: 20, color: '#000' }}>
						<span id="ch-unsaved-title" style={{ fontSize: 15 }}>
							Save {countRows(drafts.rows.length)} to {title}?
						</span>
						<div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
							<Button color="inherit" onClick={() => onSelect(current)} style={dialogButtonStyle}>
								Cancel
							</Button>
							<Button
								color="inherit"
								onClick={() => setDrafts({ table: selected, rows: [] })}
								style={dialogButtonStyle}
							>
								Discard
							</Button>
							<Button variant="contained" onClick={save} style={dialogButtonStyle}>
								Save
							</Button>
						</div>
					</div>
				</Dialog>
			)}
		</>
	);
};

function describeLeftOut(selection: SandboxSelection, name: string, engine: string): string {
	const target: string | undefined = selection.redirects.get(name);

	if (target) {
		return `${name} is not copied to the sandbox. Reads and writes go to ${target}, which is not copied either.`;
	}

	if (isUnsupportedView(engine)) {
		return `${name} is not copied to the sandbox, because the sandbox does not support ${engine} tables.`;
	}

	return `${name} is not copied to the sandbox, because nothing in the sandbox reads or writes it.`;
}

type DefinitionProps = {
	table: TableProps;
};

const Definition: React.FC<DefinitionProps> = ({ table }) => {
	const source: string = table.createCommand;
	const [formatted, setFormatted] = useState<string | null>(null);

	useEffect(() => {
		let isOutdated = false;

		formatDefinition(source).then((text) => {
			if (!isOutdated) {
				setFormatted(text);
			}
		});

		return () => {
			isOutdated = true;
		};
	}, [source]);

	return (
		<pre
			aria-label="sandbox-definition"
			tabIndex={0}
			style={{
				flex: 1,
				minHeight: 0,
				margin: 0,
				padding: '8px 16px',
				overflow: 'auto',
				fontFamily: 'var(--font-jb-mono-regular), monospace',
				fontSize: 13,
				lineHeight: 1.45,
			}}
		>
			{formatted ?? source}
		</pre>
	);
};

const Placeholder: React.FC<React.PropsWithChildren> = ({ children }) => (
	<div
		style={{
			flex: 1,
			display: 'flex',
			flexDirection: 'column',
			alignItems: 'center',
			justifyContent: 'center',
			gap: 12,
			padding: 16,
			fontSize: 14,
			textAlign: 'center',
			overflow: 'auto',
		}}
	>
		{children}
	</div>
);

export default SandboxPanel;
