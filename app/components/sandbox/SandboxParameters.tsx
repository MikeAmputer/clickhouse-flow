import React, { useState, type CSSProperties } from 'react';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import type { ViewParameter } from '../../schema/definition';
import { formatType } from '../../schema/nestedType';
import { isNullWord } from '../../sandbox/cellText';
import { listEmptyValues, listEnumNames } from '../../sandbox/cellValues';
import { composeRowDetails } from '../../sandbox/rowDetails';
import type { SandboxCell, SandboxInputRow } from '../../sandbox/session';
import { composeStartValue } from '../../sandbox/viewParameters';
import SandboxResizeHandle from './SandboxResizeHandle';
import {
	EnumSelect,
	FieldWidthsContext,
	mutedStyle,
	TextInput,
	useFieldWidths,
	ValueItems,
	type FieldWidths,
} from './SandboxValues';

export type SandboxParametersProps = {
	parameters: readonly ViewParameter[];
	values: SandboxInputRow;
	isOpen: boolean;
	onChange: (values: SandboxInputRow) => void;
	onEnter: () => void;
	onToggle: () => void;
};

const toggleHeight = 26;
const minCardWidth = 200;
const maxTypeWidth = 340;
const minResizedWidth = 80;
const characterWidth = 7.9;
const typeCharacterWidth = 6.7;
const headerPadding = 8;
const enumArrowWidth = 24;
const borderWidth = 1;
const cardBorder = `${borderWidth}px solid #b8c4d2`;

const areaStyle: CSSProperties = {
	display: 'flex',
	flexDirection: 'column',
	minHeight: toggleHeight + 2,
	maxHeight: '60%',
	borderTop: '1px solid #e0e0e0',
	borderBottom: '1px solid #e0e0e0',
	fontSize: 13,
};

const toggleStyle: CSSProperties = {
	display: 'flex',
	alignItems: 'center',
	gap: 4,
	flexShrink: 0,
	width: '100%',
	height: toggleHeight,
	padding: '0 16px 0 6px',
	overflow: 'hidden',
	color: '#333',
	textAlign: 'left',
	whiteSpace: 'nowrap',
	cursor: 'pointer',
};

const toggleIconStyle: CSSProperties = { flexShrink: 0, color: '#777', fontSize: 18 };

const summaryStyle: CSSProperties = {
	display: 'flex',
	gap: 16,
	minWidth: 0,
	marginLeft: 12,
	overflow: 'hidden',
	fontFamily: 'var(--font-jb-mono-regular), monospace',
	fontSize: 12,
};

const summaryValueStyle: CSSProperties = {
	flexShrink: 0,
	maxWidth: 240,
	overflow: 'hidden',
	textOverflow: 'ellipsis',
};

const barStyle: CSSProperties = {
	flexWrap: 'wrap',
	alignItems: 'flex-start',
	gap: 8,
	minHeight: 0,
	padding: '2px 8px 8px',
	overflow: 'auto',
	fontFamily: 'var(--font-jb-mono-regular), monospace',
};

const cardStyle: CSSProperties = { maxWidth: '100%', border: cardBorder, borderRadius: 4, backgroundColor: '#fff' };

const headerStyle: CSSProperties = {
	position: 'relative',
	padding: `3px ${headerPadding}px 4px`,
	borderBottom: cardBorder,
	borderRadius: '3px 3px 0 0',
	backgroundColor: '#dfe7f1',
	lineHeight: 1.25,
};

const headerTextStyle: CSSProperties = {
	width: 0,
	minWidth: '100%',
	overflow: 'hidden',
	textOverflow: 'ellipsis',
	whiteSpace: 'nowrap',
};

const itemsStyle: CSSProperties = {
	padding: '4px 8px',
	borderTop: '1px solid #e0e0e0',
	backgroundColor: '#fafafa',
	overflowX: 'auto',
};

const inputStyle: CSSProperties = {
	width: '100%',
	height: 26,
	padding: '0 8px',
	border: 0,
	borderRadius: '0 0 3px 3px',
	backgroundColor: '#fff',
	color: '#000',
	fontFamily: 'inherit',
	fontSize: 'inherit',
};

const SandboxParameters: React.FC<SandboxParametersProps> = (props) => {
	const { parameters, values, isOpen, onChange, onEnter, onToggle } = props;
	const ToggleIcon = isOpen ? KeyboardArrowDownIcon : ChevronRightIcon;
	const fieldWidths: FieldWidths = useFieldWidths();

	const change = (name: string, value: SandboxCell | undefined): void => {
		const others: SandboxInputRow = Object.fromEntries(Object.entries(values).filter(([other]) => other !== name));

		onChange(value === undefined ? others : { ...others, [name]: value });
	};

	const onKeyDown = (event: React.KeyboardEvent): void => {
		if (event.key === 'Enter' && !event.defaultPrevented && event.target instanceof HTMLInputElement) {
			event.preventDefault();
			onEnter();
		}
	};

	return (
		<FieldWidthsContext.Provider value={fieldWidths}>
			<div style={areaStyle}>
				<button
					type="button"
					aria-label="Parameters"
					aria-expanded={isOpen}
					title={isOpen ? 'Hide parameters' : 'Show parameters'}
					onClick={onToggle}
					style={toggleStyle}
				>
					<ToggleIcon style={toggleIconStyle} />
					<span style={{ fontWeight: 600 }}>Parameters</span>
					{!isOpen && <ParameterSummary parameters={parameters} values={values} />}
				</button>
				<div
					role="group"
					aria-label="View parameters"
					onKeyDown={onKeyDown}
					style={{ ...barStyle, display: isOpen ? 'flex' : 'none' }}
				>
					{parameters.map((parameter) => (
						<ParameterField
							key={parameter.name}
							parameter={parameter}
							value={Object.hasOwn(values, parameter.name) ? values[parameter.name] : undefined}
							onChange={(value) => change(parameter.name, value)}
						/>
					))}
				</div>
			</div>
		</FieldWidthsContext.Provider>
	);
};

type ParameterSummaryProps = {
	parameters: readonly ViewParameter[];
	values: SandboxInputRow;
};

const ParameterSummary: React.FC<ParameterSummaryProps> = ({ parameters, values }) => (
	<span style={summaryStyle}>
		{parameters.map(({ name }) => {
			const value: SandboxCell | undefined = Object.hasOwn(values, name) ? values[name] : undefined;

			return (
				<span key={name} style={summaryValueStyle}>
					<span style={{ color: '#5a6675' }}>{name} = </span>
					{value ? value : <span style={mutedStyle}>{describeNoText(value)}</span>}
				</span>
			);
		})}
	</span>
);

type ParameterFieldProps = {
	parameter: ViewParameter;
	value: SandboxCell | undefined;
	onChange: (value: SandboxCell | undefined) => void;
};

const ParameterField: React.FC<ParameterFieldProps> = ({ parameter, value, onChange }) => {
	const { name, type } = parameter;
	const [size, setSize] = useState<CSSProperties>({ minWidth: measureCard(type) });
	const [detail] = composeRowDetails([
		{ position: 0, column: { name, type, kind: '', editable: true }, value: value ?? undefined },
	]);

	const changeText = (text: string): void => {
		if (text === '') {
			onChange(composeStartValue(type));
		} else {
			onChange(isNullWord(text, type) ? null : text);
		}
	};

	return (
		<div style={{ ...cardStyle, ...size }}>
			<div title={`${name} | ${formatType(type)}`} style={headerStyle}>
				<div style={{ ...headerTextStyle, fontWeight: 600 }}>{name}</div>
				<div style={{ ...headerTextStyle, color: '#5a6675', fontSize: 11 }}>{type}</div>
				<SandboxResizeHandle
					label={`Resize ${name}`}
					onResize={(width) => setSize({ width: Math.max(minResizedWidth, width + 2 * borderWidth) })}
					onFit={() => setSize({ minWidth: `min(100%, ${measureFullCard(parameter, value)}px)` })}
				/>
			</div>
			{listEnumNames(type) ? (
				<EnumSelect label={name} type={type} value={value} onChange={onChange} style={inputStyle} />
			) : (
				<TextInput
					label={name}
					type={type}
					text={value ?? ''}
					value={value}
					emptyValues={listEmptyValues(type, null)}
					size={1}
					onTextChange={changeText}
					onEmptyChange={onChange}
					style={inputStyle}
				/>
			)}
			{detail?.kind === 'items' && (
				<div style={itemsStyle}>
					<ValueItems
						label={name}
						path={name}
						fields={detail.fields}
						items={detail.items}
						isList={detail.isList}
						onChange={(items) => onChange(detail.toCells(items)[name])}
					/>
				</div>
			)}
		</div>
	);
};

function describeNoText(value: SandboxCell | undefined): string {
	if (value === undefined) {
		return 'no value';
	}

	return value === null ? 'NULL' : 'empty';
}

function measureCard(type: string): number {
	return Math.max(minCardWidth, Math.min(maxTypeWidth, measureType(type)));
}

function measureFullCard({ name, type }: ViewParameter, value: SandboxCell | undefined): number {
	const texts: string[] = [name, value ?? '', ...(listEnumNames(type) ?? [])];
	const textWidth: number = Math.max(...texts.map((text) => text.length)) * characterWidth;

	return Math.max(minCardWidth, measureType(type), Math.ceil(textWidth) + 2 * headerPadding + enumArrowWidth);
}

function measureType(type: string): number {
	return Math.ceil(type.length * typeCharacterWidth) + 2 * headerPadding;
}

export default SandboxParameters;
