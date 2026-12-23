import React, { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Modal } from '@mui/material';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DataObjectIcon from '@mui/icons-material/DataObject';
import { writeClipboard } from '../../sandbox/clipboard';
import { formatJson, isJson } from '../../sandbox/jsonText';
import { normalizeLineBreaks, restoreLineBreaks } from '../../sandbox/lineBreaks';

export type ChSandboxTextBoxProps = {
	label: string;
	text: string;
	initialText?: string;
	initialCaret?: number;
	anchor: DOMRect;
	onChange: ((text: string) => void) | null;
	onClose: () => void;
};

type BoxSize = {
	width: number;
	height: number | undefined;
};

type GrabOffset = {
	x: number;
	y: number;
};

const screenMargin: number = 16;
const defaultWidth: number = 520;
const minWidth: number = 260;
const minHeight: number = 90;
const maxInitialTextHeight: number = 320;
const minRows: number = 4;
const maxRows: number = 15;
const lineHeight: number = 19;

const boxStyle: CSSProperties = {
	position: 'absolute',
	display: 'flex',
	overflow: 'hidden',
	border: '1px solid #1976d2',
	borderRadius: 3,
	backgroundColor: '#fff',
	boxShadow: '0 4px 16px rgba(0, 0, 0, 0.3)',
	color: '#000',
	outline: 'none',
};

const textStyle: CSSProperties = {
	flex: '1 1 auto',
	minHeight: minRows * lineHeight,
	padding: '3px 7px',
	border: 0,
	outline: 'none',
	resize: 'none',
	fieldSizing: 'content',
	fontFamily: 'var(--font-jb-mono-regular), monospace',
	fontSize: 13,
	lineHeight: `${lineHeight}px`,
	overflowWrap: 'anywhere',
};

const barStyle: CSSProperties = {
	display: 'flex',
	alignItems: 'center',
	gap: 12,
	flexShrink: 0,
	height: 24,
	paddingLeft: 8,
	backgroundColor: '#f5f5f5',
	color: '#555',
	fontSize: 12,
};

const hintStyle: CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };

const barButtonStyle: CSSProperties = {
	display: 'inline-flex',
	alignItems: 'center',
	flexShrink: 0,
	gap: 4,
	color: '#1976d2',
	cursor: 'pointer',
};

const handleStyle: CSSProperties = {
	flexShrink: 0,
	width: 24,
	height: '100%',
	marginLeft: 'auto',
	padding: 6,
	touchAction: 'none',
};

const cornerLine = '2px solid #9e9e9e';

const stopPropagation = (event: React.SyntheticEvent): void => event.stopPropagation();

const ChSandboxTextBox: React.FC<ChSandboxTextBoxProps> = (props) => {
	const { label, text, initialText, initialCaret = 0, anchor, onChange, onClose } = props;
	const box = useRef<HTMLDivElement>(null);
	const grabOffset = useRef<GrabOffset>({ x: 0, y: 0 });
	const [edited, setEdited] = useState<string>(initialText ?? normalizeLineBreaks(text));
	const [size, setSize] = useState<BoxSize>({ width: Math.max(defaultWidth, anchor.width), height: undefined });
	const [copyLabel, setCopyLabel] = useState<string>('Copy');
	const canFormat: boolean = useMemo(() => isJson(edited), [edited]);

	const opensUp: boolean = anchor.top + anchor.bottom > window.innerHeight;
	const width: number = Math.min(size.width, window.innerWidth - 2 * screenMargin);
	const left: number = Math.max(screenMargin, Math.min(anchor.left, window.innerWidth - screenMargin - width));
	const maxHeight: number = (opensUp ? anchor.bottom : window.innerHeight - anchor.top) - screenMargin;

	const keep = (): void => {
		const changed: string = restoreLineBreaks(edited, text);

		if (onChange && changed !== text) {
			onChange(changed);
		}

		onClose();
	};

	const onKeyDown = (event: React.KeyboardEvent): void => {
		event.stopPropagation();

		if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
			event.preventDefault();
			keep();
		}
	};

	const format = (): void => {
		setEdited(formatJson(edited));
		setCopyLabel('Copy');
	};

	const copy = (): void => {
		writeClipboard(restoreLineBreaks(edited, text)).then(
			() => setCopyLabel('Copied'),
			(error: unknown) => {
				console.error(`Failed to copy the value of "${label}":`, error);
				setCopyLabel('Could not copy');
			},
		);
	};

	const grab = (event: React.PointerEvent): void => {
		const rect: DOMRect = (box.current as HTMLDivElement).getBoundingClientRect();

		grabOffset.current = {
			x: rect.right - event.clientX,
			y: opensUp ? event.clientY - rect.top : rect.bottom - event.clientY,
		};
		event.currentTarget.setPointerCapture(event.pointerId);
	};

	const resize = (event: React.PointerEvent): void => {
		if (!event.currentTarget.hasPointerCapture(event.pointerId)) {
			return;
		}

		const rect: DOMRect = (box.current as HTMLDivElement).getBoundingClientRect();
		const { x, y } = grabOffset.current;
		const height: number = opensUp ? rect.bottom - event.clientY + y : event.clientY + y - rect.top;

		setSize({
			width: Math.max(minWidth, Math.min(event.clientX + x, window.innerWidth - screenMargin) - rect.left),
			height: Math.max(minHeight, height),
		});
	};

	return (
		<Modal
			open
			onClose={(_, reason) => (reason === 'escapeKeyDown' ? onClose() : keep())}
			onKeyDown={onKeyDown}
			onPaste={stopPropagation}
			onClick={stopPropagation}
			onDoubleClick={stopPropagation}
			slotProps={{ backdrop: { invisible: true } }}
		>
			<div
				ref={box}
				role="dialog"
				aria-label={label}
				tabIndex={-1}
				style={{
					...boxStyle,
					flexDirection: opensUp ? 'column-reverse' : 'column',
					left,
					...(opensUp ? { bottom: Math.max(0, window.innerHeight - anchor.bottom) } : { top: anchor.top }),
					width,
					height: size.height,
					maxHeight,
				}}
			>
				<TextArea
					label={label}
					text={edited}
					initialCaret={initialCaret}
					maxHeight={size.height === undefined ? maxInitialTextHeight : undefined}
					onChange={onChange && setEdited}
				/>

				<div style={barStyle}>
					{onChange ? (
						<span style={hintStyle}>Ctrl+Enter to keep, Esc to cancel</span>
					) : (
						<button type="button" onClick={copy} style={barButtonStyle}>
							<ContentCopyIcon sx={{ fontSize: 13 }} />
							{copyLabel}
						</button>
					)}
					{canFormat && (
						<button
							type="button"
							onMouseDown={(event) => event.preventDefault()}
							onClick={format}
							style={barButtonStyle}
						>
							<DataObjectIcon sx={{ fontSize: 13 }} />
							Format JSON
						</button>
					)}
					<div
						aria-hidden="true"
						title="Drag to resize"
						onPointerDown={grab}
						onPointerMove={resize}
						style={{ ...handleStyle, cursor: opensUp ? 'nesw-resize' : 'nwse-resize' }}
					>
						<div
							style={{
								height: '100%',
								borderRight: cornerLine,
								...(opensUp ? { borderTop: cornerLine } : { borderBottom: cornerLine }),
							}}
						/>
					</div>
				</div>
			</div>
		</Modal>
	);
};

type TextAreaProps = {
	label: string;
	text: string;
	initialCaret: number;
	maxHeight: number | undefined;
	onChange: ((text: string) => void) | null;
};

const TextArea: React.FC<TextAreaProps> = ({ label, text, initialCaret, maxHeight, onChange }) => {
	const input = useRef<HTMLTextAreaElement>(null);
	const caret = useRef<number>(initialCaret);

	useEffect(() => {
		input.current?.focus();
		input.current?.setSelectionRange(caret.current, caret.current);
	}, []);

	return (
		<textarea
			ref={input}
			aria-label={label}
			value={text}
			readOnly={onChange === null}
			rows={Math.max(minRows, Math.min(maxRows, text.split('\n').length))}
			onChange={(event) => onChange?.(event.target.value)}
			spellCheck={false}
			autoComplete="off"
			style={{ ...textStyle, maxHeight }}
		/>
	);
};

export default ChSandboxTextBox;
