import React, { useId, useState } from 'react';
import { Button, Dialog } from '@mui/material';
import { transferFormat } from '../../sandbox/transfer';
import { dialogButtonStyle } from './ChSandboxToolbar';

type ChSandboxDialogProps = {
	title: string;
	description: string;
	confirmLabel: string;
	canConfirm: boolean;
	isWide?: boolean;
	onConfirm: () => void;
	onClose: () => void;
	children: React.ReactNode;
};

const ChSandboxDialog: React.FC<ChSandboxDialogProps> = (props) => {
	const titleId: string = useId();

	return (
		<Dialog open onClose={props.onClose} fullWidth maxWidth={props.isWide ? 'md' : 'xs'} aria-labelledby={titleId}>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					props.onConfirm();
				}}
				style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16, color: '#000' }}
			>
				<span id={titleId} style={{ fontSize: 16, fontWeight: 500, overflowWrap: 'anywhere' }}>
					{props.title}
				</span>
				<span style={{ fontSize: 13, color: '#555' }}>{props.description}</span>

				{props.children}

				<div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
					<Button color="inherit" onClick={props.onClose} style={dialogButtonStyle}>
						Cancel
					</Button>
					<Button type="submit" variant="contained" disabled={!props.canConfirm} style={dialogButtonStyle}>
						{props.confirmLabel}
					</Button>
				</div>
			</form>
		</Dialog>
	);
};

export type PasteDialogProps = {
	table: string;
	onAdd: (text: string) => void;
	onClose: () => void;
};

export const PasteDialog: React.FC<PasteDialogProps> = ({ table, onAdd, onClose }) => {
	const [text, setText] = useState<string>('');

	return (
		<ChSandboxDialog
			title={`Paste rows into ${table}`}
			description={`Rows in ${transferFormat}: a line with column names, a line with types, then one row per line. They are inserted right away.`}
			confirmLabel="Insert rows"
			canConfirm={text.trim() !== ''}
			isWide
			onConfirm={() => onAdd(text)}
			onClose={onClose}
		>
			<textarea
				autoFocus
				aria-label="Rows to paste"
				value={text}
				onChange={(event) => setText(event.target.value)}
				spellCheck={false}
				rows={12}
				style={{
					padding: 8,
					border: '1px solid #bdbdbd',
					borderRadius: 4,
					fontFamily: 'var(--font-jb-mono-regular), monospace',
					fontSize: 13,
					whiteSpace: 'pre',
					resize: 'vertical',
				}}
			/>
		</ChSandboxDialog>
	);
};

export type RowCountDialogProps = {
	title: string;
	description: string;
	confirmLabel: string;
	initialCount: number;
	maxCount: number;
	onConfirm: (count: number) => void;
	onClose: () => void;
};

export const RowCountDialog: React.FC<RowCountDialogProps> = (props) => {
	const [count, setCount] = useState<string>(String(props.initialCount));

	return (
		<ChSandboxDialog
			title={props.title}
			description={props.description}
			confirmLabel={props.confirmLabel}
			canConfirm={/^[1-9]\d*$/.test(count)}
			onConfirm={() => props.onConfirm(Number(count))}
			onClose={props.onClose}
		>
			<div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
				<label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14 }}>
					Rows
					<input
						autoFocus
						type="number"
						min={1}
						max={props.maxCount}
						step={1}
						value={count}
						onChange={(event) => {
							const typed: string = event.target.value;

							setCount(Number(typed) > props.maxCount ? String(props.maxCount) : typed);
						}}
						style={{
							width: 110,
							padding: '4px 8px',
							border: '1px solid #bdbdbd',
							borderRadius: 4,
							color: '#000',
						}}
					/>
				</label>
			</div>
		</ChSandboxDialog>
	);
};
