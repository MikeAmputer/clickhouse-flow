import { parseTupleField, parseType, type ParsedType } from './columnTypes';
import { quoteString } from './rewrite';
import type { SandboxCell, SandboxColumn, SandboxInputRow } from './session';

export type PastedRows = { ok: true; rows: SandboxInputRow[]; ignored: string[] } | { ok: false; error: string };

type JsonObject = Record<string, unknown>;

const numericTypeRegex = /^(?:U?Int\d+|B?Float\d+|Decimal\d*|Interval\w+)$/;
const textTypeRegex = /^(?:String|FixedString|Enum\d*|Variant|Dynamic)$/;
const containerTypes: ReadonlySet<string> = new Set(['Array', 'Map', 'Tuple']);
const isoDateRegex = /^\d{4}-\d{2}-\d{2}(?=[T ]\d)/;
const untypedNames: ReadonlySet<string> = new Set(['Variant', 'Dynamic']);
const longNumberRegex = /("(?:[^"\\]|\\.)*")|-?\d[\d.]{15,}(?:[eE][+-]?\d+)?/g;
const longNumberMark = '\uE000';
const markedNumberRegex = /"\uE000([^"]+)"/g;

export function parsePastedRows(text: string, columns: readonly SandboxColumn[]): PastedRows {
	const editable: SandboxColumn[] = columns.filter((column) => column.editable);
	const trimmed: string = text.trim();

	if (trimmed === '') {
		return { ok: false, error: 'There are no rows to add.' };
	}

	if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
		const parsed: JsonObject[] | null = parseJson(trimmed);

		if (parsed) {
			return composeFromJson(parsed, editable);
		}
	}

	return composeFromCells(parseDelimited(text, findDelimiter(text, editable)), editable);
}

export function toCell(value: unknown, type: string): SandboxCell {
	if (value === null || value === undefined) {
		return null;
	}

	const parsed: ParsedType = parseType(type);

	if (typeof value !== 'object') {
		return toScalar(value, parsed);
	}

	return containerTypes.has(parsed.name) || (untypedNames.has(parsed.name) && Array.isArray(value))
		? toLiteral(value, type)
		: composeJson(value);
}

function parseJson(text: string): JsonObject[] | null {
	const candidates: string[] = [
		text,
		`[${text
			.split(/\r?\n/)
			.filter((line) => line.trim() !== '')
			.join(',')}]`,
	];

	for (const candidate of candidates) {
		try {
			const value: unknown = JSON.parse(
				candidate.replace(longNumberRegex, (match, quoted) => quoted ?? `"${longNumberMark}${match}"`),
			);
			const rows: unknown[] = Array.isArray(value) ? value : [value];

			if (rows.every(isJsonObject)) {
				return rows;
			}
		} catch {
			continue;
		}
	}

	return null;
}

function isJsonObject(value: unknown): value is JsonObject {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function composeFromJson(objects: readonly JsonObject[], columns: readonly SandboxColumn[]): PastedRows {
	const types: Map<string, string> = new Map(columns.map((column): [string, string] => [column.name, column.type]));
	const names: string[] = Array.from(new Set(objects.flatMap((object) => Object.keys(object))));
	const ignored: string[] = names.filter((name) => !types.has(name));

	if (names.length > 0 && ignored.length === names.length) {
		return { ok: false, error: `The table has no column named ${ignored.join(', ')}.` };
	}

	const rows: SandboxInputRow[] = objects.map((object) =>
		Object.fromEntries(
			Object.entries(object)
				.filter(([name]) => types.has(name))
				.map(([name, value]): [string, SandboxCell] => [name, toCell(value, types.get(name) as string)]),
		),
	);

	return { ok: true, rows, ignored };
}

function composeFromCells(lines: readonly string[][], columns: readonly SandboxColumn[]): PastedRows {
	const byName: Map<string, SandboxColumn> = new Map(
		columns.map((column): [string, SandboxColumn] => [column.name.toLowerCase(), column]),
	);
	const header: (SandboxColumn | undefined)[] = lines[0].map((cell) => byName.get(cell.trim().toLowerCase()));
	const hasHeader: boolean = header.filter((column) => column !== undefined).length * 2 > header.length;
	const targets: readonly (SandboxColumn | undefined)[] = hasHeader ? header : columns;
	const values: readonly string[][] = hasHeader ? lines.slice(1) : lines;
	const tooLong: string[] | undefined = values.find((line) => line.length > targets.length);

	if (values.length === 0) {
		return { ok: false, error: 'There are only column names, but no rows.' };
	}

	if (tooLong) {
		return {
			ok: false,
			error: `A row has ${tooLong.length} values, but there are only ${targets.length} columns to fill.`,
		};
	}

	const rows: SandboxInputRow[] = values.map((line) =>
		Object.fromEntries(
			line.flatMap((text, index): [string, SandboxCell][] => {
				const column: SandboxColumn | undefined = targets[index];

				return column && text !== '' ? [[column.name, parseTextCell(text, column.type)]] : [];
			}),
		),
	);

	return { ok: true, rows, ignored: hasHeader ? lines[0].filter((_, index) => !header[index]) : [] };
}

export function parseTextCell(text: string, type: string): SandboxCell {
	const parsed: ParsedType = parseType(type);
	const isNull: boolean = text === '\\N' || text === 'ᴺᵁᴸᴸ' || isNullWord(text, type);

	return isNull ? null : toScalar(text, parsed);
}

export function isNullWord(text: string, type: string): boolean {
	const { name, isNullable } = parseType(type);

	return text === 'NULL' && isNullable && !textTypeRegex.test(name);
}

function findDelimiter(text: string, columns: readonly SandboxColumn[]): string | null {
	const firstLine: string = text.trimStart().split(/\r?\n/, 1)[0];

	if (firstLine.includes('\t')) {
		return '\t';
	}

	if (columns.length === 1) {
		return null;
	}

	return firstLine.split(';').length > firstLine.split(',').length ? ';' : ',';
}

function parseDelimited(text: string, delimiter: string | null): string[][] {
	const lines: string[][] = [];
	let cells: string[] = [];
	let cell: string = '';
	let isQuoted: boolean = false;

	const endCell = (): void => {
		cells.push(cell);
		cell = '';
	};

	const endLine = (): void => {
		const isBlank: boolean = cells.length === 0 && cell.trim() === '';

		endCell();

		if (!isBlank) {
			lines.push(cells);
		}

		cells = [];
	};

	for (let index = 0; index < text.length; index++) {
		const character: string = text[index];

		if (isQuoted) {
			if (character !== '"') {
				cell += character;
			} else if (text[index + 1] === '"') {
				cell += '"';
				index++;
			} else {
				isQuoted = false;
			}
		} else if (character === '"' && cell === '') {
			isQuoted = true;
		} else if (character === delimiter) {
			endCell();
		} else if (character === '\n') {
			endLine();
		} else if (character !== '\r') {
			cell += character;
		}
	}

	endLine();

	return lines;
}

function toLiteral(value: unknown, type: string): string {
	if (value === null || value === undefined) {
		return 'NULL';
	}

	const parsed: ParsedType = parseType(type);
	const { name, args } = parsed;

	if (untypedNames.has(name)) {
		return toUntypedLiteral(value);
	}

	if (typeof value !== 'object') {
		const text: string = toScalar(value, parsed);

		return isWrittenBare(name) ? text : quoteString(text);
	}

	if (name === 'Array' && Array.isArray(value)) {
		return `[${value.map((item) => toLiteral(item, args[0])).join(',')}]`;
	}

	if (name === 'Map') {
		const pairs: string[] = Object.entries(value).map(
			([key, item]) => `${toLiteral(key, args[0])}:${toLiteral(item, args[1])}`,
		);

		return `{${pairs.join(',')}}`;
	}

	if (name === 'Tuple') {
		const items: string[] = args.map(parseTupleField).map((field, index) => {
			const item: unknown = Array.isArray(value)
				? (value as unknown[])[index]
				: (value as JsonObject)[field.name ?? String(index + 1)];

			return toLiteral(item, field.type);
		});

		return `(${items.join(',')})`;
	}

	return quoteString(composeJson(value));
}

function toUntypedLiteral(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map((item) => toLiteral(item, 'Dynamic')).join(',')}]`;
	}

	if (typeof value === 'object') {
		return quoteString(composeJson(value));
	}

	const text: string = toText(value);

	return typeof value === 'string' && text === value ? quoteString(text) : text;
}

function composeJson(value: unknown): string {
	return JSON.stringify(value).replace(markedNumberRegex, '$1');
}

function toText(value: unknown): string {
	const text: string = String(value);

	return text.startsWith(longNumberMark) ? text.slice(longNumberMark.length) : text;
}

function toScalar(value: unknown, { name }: ParsedType): string {
	if (typeof value === 'boolean' && numericTypeRegex.test(name)) {
		return value ? '1' : '0';
	}

	const text: string = toText(value);

	return name === 'Date' || name === 'Date32' ? (isoDateRegex.exec(text)?.[0] ?? text) : text;
}

export function isWrittenBare(name: string): boolean {
	return numericTypeRegex.test(name) || name === 'Bool';
}
