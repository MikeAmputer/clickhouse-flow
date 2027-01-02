import React, { createContext, useContext, useMemo, useRef, useState, type CSSProperties } from 'react';
import AddIcon from '@mui/icons-material/Add';
import CloseIcon from '@mui/icons-material/Close';
import OpenInFullIcon from '@mui/icons-material/OpenInFull';
import UnfoldMoreIcon from '@mui/icons-material/UnfoldMore';
import type { SandboxCell } from '../../sandbox/session';
import { canBeLong, isNullWord } from '../../sandbox/cellText';
import {
	composeBlankValue,
	describeShape,
	fromItems,
	listEmptyValues,
	listEnumNames,
	toItems,
	type CellValue,
	type EmptyValue,
	type ValueField,
	type ValueShape,
} from '../../sandbox/cellValues';
import { hasLineBreaks, normalizeLineBreaks, showLineBreaks } from '../../sandbox/lineBreaks';
import { isTransferText } from '../../sandbox/transfer';
import SandboxResizeHandle from './SandboxResizeHandle';
import SandboxTextBox from './SandboxTextBox';

export type FieldWidths = {
	widths: Readonly<Record<string, number | undefined>>;
	onResize: (path: string, width: number | undefined) => void;
};

export const FieldWidthsContext = createContext<FieldWidths>({ widths: {}, onResize: () => {} });

export const useFieldWidths = (): FieldWidths => {
	const [widths, setWidths] = useState<FieldWidths['widths']>({});

	return useMemo<FieldWidths>(
		() => ({ widths, onResize: (path, width) => setWidths((current) => ({ ...current, [path]: width })) }),
		[widths],
	);
};

export const ReadOnlyContext = createContext<boolean>(false);

export const mutedStyle: CSSProperties = { color: '#9e9e9e', fontStyle: 'italic' };

const shownItemsStep = 200;
const minFieldWidth = 140;
const minResizedWidth = 40;
const itemCellGap = 12;
const maxInputSize = 60;

const itemCellStyle: CSSProperties = {
	position: 'relative',
	padding: `1px ${itemCellGap}px 1px 0`,
	verticalAlign: 'top',
	textAlign: 'left',
};

const itemNumberStyle: CSSProperties = {
	...itemCellStyle,
	minWidth: 28,
	color: '#777',
	fontWeight: 400,
	lineHeight: '22px',
	userSelect: 'none',
};

const fieldNameStyle: CSSProperties = { ...itemCellStyle, color: '#555', fontWeight: 600 };

const textStyle: CSSProperties = {
	display: 'block',
	maxWidth: 480,
	lineHeight: '22px',
	whiteSpace: 'pre-wrap',
	overflowWrap: 'anywhere',
};

const fieldStyle: CSSProperties = {
	minWidth: minFieldWidth,
	height: 22,
	padding: '0 4px',
	border: '1px solid #c4c4c4',
	borderRadius: 3,
	backgroundColor: '#fff',
	color: '#000',
	fontFamily: 'inherit',
	fontSize: 'inherit',
};

const fieldHandleStyle: CSSProperties = { right: 1, width: 9, borderLeft: '1px solid #d0d0d0' };

const smallButtonStyle: CSSProperties = {
	display: 'inline-flex',
	alignItems: 'center',
	gap: 2,
	height: 22,
	color: '#1976d2',
	cursor: 'pointer',
};

const readOnlyButtonClass = 'disabled:pointer-events-none disabled:opacity-50';

const inputButtonStyle: CSSProperties = {
	position: 'absolute',
	top: 0,
	bottom: 0,
	right: 2,
	display: 'flex',
	alignItems: 'center',
	color: '#777',
	cursor: 'pointer',
};

const expandSpace = 20;
const switchSpace = 16;

type OpenTextBox = {
	anchor: DOMRect;
	text: string;
	caret: number;
};

export type TextInputProps = {
	label: string;
	type: string;
	text: string;
	value: SandboxCell | undefined;
	emptyValues: readonly EmptyValue[];
	size?: number;
	autoFocus?: boolean;
	acceptsRows?: boolean;
	style: CSSProperties;
	onTextChange: (text: string) => void;
	onEmptyChange: (value: SandboxCell | undefined) => void;
	onFocus?: () => void;
	onBlur?: () => void;
};

export const TextInput: React.FC<TextInputProps> = ({
	label,
	type,
	text,
	value,
	emptyValues,
	acceptsRows = false,
	style,
	onTextChange,
	onEmptyChange,
	...others
}) => {
	const isReadOnly: boolean = useContext(ReadOnlyContext);
	const input = useRef<HTMLInputElement>(null);
	const [textBox, setTextBox] = useState<OpenTextBox | null>(null);
	const canExpand: boolean = canBeLong(type);
	const isMultiline: boolean = hasLineBreaks(text);
	const position: number = Math.max(
		0,
		emptyValues.findIndex((empty) => empty.value === value),
	);
	const next: EmptyValue | undefined = emptyValues[(position + 1) % emptyValues.length];
	const placeholder: string | undefined = value === '' ? 'empty' : value ? undefined : emptyValues[position]?.text;
	const canSwitch: boolean = text === '' && emptyValues.length > 1;

	const openTextBox = (inserted = ''): void => {
		const element = input.current as HTMLInputElement;
		const shown: string = normalizeLineBreaks(text);
		const added: string = normalizeLineBreaks(inserted);
		const end: number = element.selectionEnd ?? shown.length;
		const start: number = added === '' ? end : (element.selectionStart ?? end);

		element.focus();
		setTextBox({
			anchor: element.getBoundingClientRect(),
			text: shown.slice(0, start) + added + shown.slice(end),
			caret: start + added.length,
		});
	};

	const onKeyDown = (event: React.KeyboardEvent): void => {
		const { key, altKey } = event;
		const hasModifier: boolean = altKey || event.ctrlKey || event.metaKey;
		const isTyped: boolean = key.length === 1 && !isReadOnly;
		const isEdit: boolean = isTyped || key === 'Enter' || key === 'Backspace' || key === 'Delete';

		if ((altKey && key === 'Enter') || (isMultiline && !hasModifier && isEdit)) {
			event.preventDefault();
			openTextBox(isTyped ? key : '');
		}
	};

	const onPaste = (event: React.ClipboardEvent): void => {
		const pasted: string = event.clipboardData.getData('text/plain');
		const needsTextBox: boolean = isMultiline || hasLineBreaks(pasted.trim());

		if (isReadOnly || !needsTextBox || (acceptsRows && isTransferText(pasted))) {
			return;
		}

		event.preventDefault();
		event.stopPropagation();
		openTextBox(pasted);
	};

	return (
		<div className="group" style={{ position: 'relative', height: '100%' }}>
			<input
				{...others}
				ref={input}
				aria-label={label}
				value={showLineBreaks(text)}
				readOnly={isReadOnly || isMultiline}
				placeholder={placeholder}
				onChange={(event) => onTextChange(event.target.value)}
				onClick={isMultiline ? () => openTextBox() : undefined}
				onKeyDown={onKeyDown}
				onPaste={onPaste}
				spellCheck={false}
				autoComplete="off"
				className="placeholder:text-[#9e9e9e] placeholder:italic placeholder:opacity-100"
				style={canExpand ? { ...style, paddingRight: expandSpace } : style}
			/>
			{canExpand && (
				<button
					type="button"
					tabIndex={-1}
					aria-label={`Open ${label} in a text box`}
					title="Open in a text box (Alt+Enter)"
					onClick={() => openTextBox()}
					className="invisible group-focus-within:visible group-hover:visible"
					style={canSwitch ? { ...inputButtonStyle, right: switchSpace } : inputButtonStyle}
				>
					<OpenInFullIcon sx={{ fontSize: 12 }} />
				</button>
			)}
			{canSwitch && (
				<button
					type="button"
					aria-label={`Switch ${label} to ${next.text}`}
					title={`Switch to ${next.text}`}
					disabled={isReadOnly}
					onClick={() => {
						onEmptyChange(next.value);
						input.current?.focus();
					}}
					className={readOnlyButtonClass}
					style={inputButtonStyle}
				>
					<UnfoldMoreIcon sx={{ fontSize: 14 }} />
				</button>
			)}
			{textBox && (
				<SandboxTextBox
					label={label}
					text={text}
					initialText={textBox.text}
					initialCaret={textBox.caret}
					anchor={textBox.anchor}
					onChange={isReadOnly ? null : onTextChange}
					onClose={() => setTextBox(null)}
				/>
			)}
		</div>
	);
};

export type EnumSelectProps = {
	label: string;
	type: string;
	value: SandboxCell | undefined;
	defaultKind?: string;
	autoFocus?: boolean;
	style: CSSProperties;
	onChange: (value: SandboxCell | undefined) => void;
	onFocus?: () => void;
};

type EnumChoice = {
	text: string;
	value: SandboxCell | undefined;
};

export const EnumSelect: React.FC<EnumSelectProps> = ({
	label,
	type,
	value,
	defaultKind,
	style,
	onChange,
	...others
}) => {
	const isReadOnly: boolean = useContext(ReadOnlyContext);
	const names: string[] = listEnumNames(type) ?? [];
	const choices: EnumChoice[] = [
		...listEmptyValues(type, defaultKind ?? null),
		...names.map((name) => ({ text: name || "''", value: name })),
	];

	const isOmitted: boolean = value == null && defaultKind !== undefined;

	if (!isOmitted && !choices.some((choice) => choice.value === value)) {
		choices.push({ text: value ?? 'NULL', value });
	}

	const selected: number = Math.max(
		0,
		choices.findIndex((choice) => choice.value === value),
	);

	return (
		<select
			{...others}
			aria-label={label}
			value={selected}
			onChange={(event) => onChange(choices[Number(event.target.value)].value)}
			style={value == null ? { ...style, ...mutedStyle } : style}
		>
			{choices.map((choice, index) => {
				const isLocked: boolean = isReadOnly && index !== selected;

				return (
					<option
						key={index}
						value={index}
						disabled={isLocked}
						style={choice.value == null ? mutedStyle : { color: isLocked ? '#9e9e9e' : '#000', fontStyle: 'normal' }}
					>
						{choice.text}
					</option>
				);
			})}
		</select>
	);
};

type ValueInputProps = {
	label: string;
	type: string;
	value: SandboxCell;
	autoFocus: boolean;
	style: CSSProperties;
	onChange: (value: CellValue) => void;
};

const ValueInput: React.FC<ValueInputProps> = ({ label, type, value, autoFocus, style, onChange }) => {
	const [typed, setTyped] = useState<string | null>(null);
	const shown: string = typed ?? value ?? '';

	const change = (text: string): void => {
		setTyped(text);

		if (text === '') {
			onChange(composeBlankValue(type));
		} else {
			onChange(isNullWord(text, type) ? null : text);
		}
	};

	return (
		<TextInput
			label={label}
			type={type}
			text={shown}
			value={value}
			emptyValues={listEmptyValues(type, null)}
			size={Math.min(maxInputSize, shown.length + 1)}
			autoFocus={autoFocus}
			onTextChange={change}
			onEmptyChange={(changed) => {
				setTyped(null);
				onChange(changed ?? null);
			}}
			onBlur={() => setTyped(null)}
			style={style}
		/>
	);
};

export type ValueItemsProps = {
	label: string;
	path: string;
	fields: readonly ValueField[];
	items: readonly CellValue[][];
	isList: boolean;
	onChange: ((items: CellValue[][]) => void) | null;
};

export const ValueItems: React.FC<ValueItemsProps> = ({ label, path, fields, items, isList, onChange }) => {
	const { widths, onResize } = useContext(FieldWidthsContext);
	const isReadOnly: boolean = useContext(ReadOnlyContext);
	const [addedIndex, setAddedIndex] = useState<number | null>(null);
	const [shownCount, setShownCount] = useState<number>(shownItemsStep);
	const hiddenCount: number = items.length - shownCount;
	const hasNames: boolean = fields.some((field) => field.name !== '');

	const composePath = ({ name }: ValueField): string => (name ? `${path}.${name}` : path);

	const renderHandle = (field: ValueField): React.ReactNode => {
		const fieldPath: string = composePath(field);

		return (
			describeShape(field.type) === null && (
				<SandboxResizeHandle
					label={`Resize ${fieldPath} items`}
					style={fieldHandleStyle}
					onResize={(cellWidth) => onResize(fieldPath, Math.max(minResizedWidth, cellWidth - itemCellGap))}
					onFit={() => onResize(fieldPath, undefined)}
				/>
			)
		);
	};

	const changeItem = (index: number, position: number, value: CellValue): void => {
		onChange?.(
			items.map((item, itemIndex) =>
				itemIndex === index ? item.map((old, oldPosition) => (oldPosition === position ? value : old)) : item,
			),
		);
	};

	const add = (): void => {
		setAddedIndex(items.length);
		setShownCount(Math.max(shownCount, items.length + 1));
		onChange?.([...items, fields.map((field) => composeBlankValue(field.type))]);
	};

	return (
		<div>
			{items.length > 0 && (
				<table aria-label={label} style={{ borderCollapse: 'collapse' }}>
					{hasNames && (
						<thead>
							<tr>
								{isList && <td />}
								{fields.map((field) => (
									<th key={field.name} scope="col" title={`${field.name} | ${field.type}`} style={fieldNameStyle}>
										<div style={{ width: widths[composePath(field)], overflow: 'hidden', textOverflow: 'ellipsis' }}>
											{field.name}
										</div>
										{renderHandle(field)}
									</th>
								))}
							</tr>
						</thead>
					)}

					<tbody>
						{items.slice(0, shownCount).map((item, index) => (
							<tr key={index}>
								{isList && (
									<th scope="row" style={itemNumberStyle}>
										{index + 1}
									</th>
								)}
								{fields.map((field, position) => (
									<td key={field.name} style={itemCellStyle}>
										<ValueCell
											label={[label, ...(isList ? [index + 1] : []), field.name].join(' ').trim()}
											path={composePath(field)}
											type={field.type}
											value={item[position]}
											autoFocus={index === addedIndex && position === 0}
											onChange={onChange && ((value) => changeItem(index, position, value))}
										/>
										{!hasNames && index === 0 && renderHandle(field)}
									</td>
								))}
								{onChange && isList && (
									<td style={itemCellStyle}>
										<button
											type="button"
											aria-label={`Remove ${label} ${index + 1}`}
											title="Remove"
											disabled={isReadOnly}
											onClick={() => onChange(items.filter((_, itemIndex) => itemIndex !== index))}
											className={readOnlyButtonClass}
											style={{ ...smallButtonStyle, color: '#777' }}
										>
											<CloseIcon sx={{ fontSize: 14 }} />
										</button>
									</td>
								)}
							</tr>
						))}
					</tbody>
				</table>
			)}

			{hiddenCount > 0 && (
				<button
					type="button"
					onClick={() => setShownCount(shownCount + shownItemsStep)}
					style={{ ...smallButtonStyle, marginRight: 16 }}
				>
					Show more ({hiddenCount.toLocaleString('en-US')} left)
				</button>
			)}

			{onChange && isList && (
				<button
					type="button"
					aria-label={`Add to ${label}`}
					disabled={isReadOnly}
					onClick={add}
					className={readOnlyButtonClass}
					style={smallButtonStyle}
				>
					<AddIcon sx={{ fontSize: 14 }} />
					Item
				</button>
			)}

			{!onChange && items.length === 0 && <span style={{ ...mutedStyle, lineHeight: '22px' }}>empty</span>}
		</div>
	);
};

type ValueCellProps = {
	label: string;
	path: string;
	type: string;
	value: CellValue;
	autoFocus: boolean;
	onChange: ((value: CellValue) => void) | null;
};

const ValueCell: React.FC<ValueCellProps> = ({ label, path, type, value, autoFocus, onChange }) => {
	const width: number | undefined = useContext(FieldWidthsContext).widths[path];

	if (Array.isArray(value)) {
		const { fields, isList } = describeShape(type) as ValueShape;

		return (
			<ValueItems
				label={label}
				path={path}
				fields={fields}
				items={toItems(value, type)}
				isList={isList}
				onChange={onChange && ((items) => onChange(fromItems(items, type)))}
			/>
		);
	}

	if (!onChange) {
		const style: CSSProperties = width === undefined ? textStyle : { ...textStyle, width, maxWidth: undefined };

		return value ? (
			<span style={style}>{value}</span>
		) : (
			<span style={{ ...style, ...mutedStyle }}>{value === null ? 'NULL' : 'empty'}</span>
		);
	}

	const style: CSSProperties = width === undefined ? fieldStyle : { ...fieldStyle, width, minWidth: 0 };

	return listEnumNames(type) ? (
		<EnumSelect
			label={label}
			type={type}
			value={value}
			autoFocus={autoFocus}
			onChange={(changed) => onChange(changed ?? null)}
			style={style}
		/>
	) : (
		<ValueInput label={label} type={type} value={value} autoFocus={autoFocus} style={style} onChange={onChange} />
	);
};
