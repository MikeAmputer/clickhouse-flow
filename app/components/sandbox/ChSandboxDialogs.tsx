import React, { useEffect, useId, useState } from 'react';
import type { Faker } from '@faker-js/faker';
import { Button, Dialog } from '@mui/material';
import { loadFaker } from '../../sandbox/fakeRows';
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
	isReady?: boolean;
	onConfirm: (count: number) => void;
	onClose: () => void;
};

export const RowCountDialog: React.FC<RowCountDialogProps> = ({ isReady = true, ...props }) => {
	const [count, setCount] = useState<string>(String(props.initialCount));

	return (
		<ChSandboxDialog
			title={props.title}
			description={props.description}
			confirmLabel={props.confirmLabel}
			canConfirm={isReady && /^[1-9]\d*$/.test(count)}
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

export type GenerateDialogProps = {
	table: string;
	initialCount: number;
	maxCount: number;
	onGenerate: (faker: Faker, count: number) => void;
	onClose: () => void;
};

export const GenerateDialog: React.FC<GenerateDialogProps> = ({ table, onGenerate, ...others }) => {
	const [faker, setFaker] = useState<Faker | null>(null);
	const [hasFailed, setFailed] = useState<boolean>(false);

	useEffect(() => {
		let isClosed: boolean = false;

		loadFaker()
			.then((loaded) => {
				if (!isClosed) {
					setFaker(loaded);
				}
			})
			.catch((error: unknown) => {
				console.error('Failed to load the generator of fake values:', error);

				if (!isClosed) {
					setFailed(true);
				}
			});

		return () => {
			isClosed = true;
		};
	}, []);

	return (
		<RowCountDialog
			{...others}
			title={`Generate rows for ${table}`}
			description={
				hasFailed
					? 'The generator of fake values could not be loaded. Close this dialog and try again.'
					: 'Values are chosen by the name and type of each column. You can change them before you save the rows.'
			}
			confirmLabel={faker || hasFailed ? 'Generate' : 'Loading…'}
			isReady={faker !== null}
			onConfirm={(count) => faker && onGenerate(faker, count)}
		/>
	);
};
