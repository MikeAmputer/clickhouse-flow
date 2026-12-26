/**
 * Tokens of ClickHouse SQL. This is a port of src/Parsers/Lexer.cpp of ClickHouse
 * (Copyright 2016-2026 ClickHouse, Inc., Apache License 2.0):
 *
 *   word        letters, digits, _ and $: keywords, unquoted names, also 1name
 *   quoted      `name`, "name", “name” with \` and `` escapes
 *   string      'text' with \' and '' escapes, ‘text’, x'4142', b'0101', $tag$text$tag$
 *   number      1, 1.5, .5, 1e10, 0xFF, 0b01, 1_000. After a dot only digits: x.1.1 is x . 1 . 1
 *   symbol      operators and brackets
 *   error       anything else, and quotes that are not closed
 *
 * Whitespace and comments are skipped. Comments are --, //, `# ` and #! up to the end of the line, and nested block
 * comments.
 */

export type TokenKind = 'word' | 'quoted' | 'string' | 'number' | 'symbol' | 'error' | 'end';

export type Token = {
	kind: TokenKind;
	text: string;
	keyword: string;
	start: number;
	end: number;
};

type Scanned = {
	kind: TokenKind;
	end: number;
};

const skippedRegex = /(?:[\s\u0085\u180E\u200B-\u200D\u2060]+|--[^\n]*|\/\/[^\n]*|#[ !][^\n]*)+/y;
const blockCommentMarkRegex = /\/\*|\*\//g;
const digitsRegex = /\d(?:_?\d)*/y;
const hexNumberRegex =
	/0[xX][\da-fA-F](?:_?[\da-fA-F])*(?:\.(?:[\da-fA-F](?:_?[\da-fA-F])*)?)?(?:[pP](?=[^])[+-]?(?:\d(?:_?\d)*)?)?/y;
const numberRegex = /(?:0[bB][01]|\d)(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?(?:[eE](?=[^])[+-]?(?:\d(?:_?\d)*)?)?/y;
const fractionRegex = /\.(?:\d(?:_?\d)*)?(?:[eE](?=[^])[+-]?(?:\d(?:_?\d)*)?)?/y;
const numericTailRegex = /\w+/y;
const wordRegex = /[\w$]+/y;
const encodedStringRegex = /(?:[xX]'[\da-fA-F]*'|[bB]'[01]*')/y;
const encodedStringStartRegex = /[xXbB]'/y;
const heredocTagRegex = /\$\w*\$/y;
const symbolRegex = /->|<=>|<=|<>|>=|==|!=|!~\*|!~|~\*|::|\|\||\|>|@@|\\G|[()[\]{},;.+\-*/%=~<>?^:|@$\u2212]/y;
const quotes: Readonly<Record<string, string>> = {
	"'": "'",
	'"': '"',
	'`': '`',
	'\u2018': '\u2019',
	'\u201C': '\u201D',
};
const dotFollowers: ReadonlySet<string> = new Set([')', ']']);
const dotFollowerKinds: ReadonlySet<TokenKind> = new Set<TokenKind>(['word', 'quoted', 'number']);

export function tokenize(sql: string): Token[] {
	const tokens: Token[] = [];
	let position = skipIgnored(sql, 0);

	while (position < sql.length) {
		const { kind, end }: Scanned = scan(sql, position, tokens.at(-1));
		const source: string = sql.slice(position, end);
		const text: string = source === '\u2212' ? '-' : source;

		tokens.push({ kind, text, keyword: kind === 'word' ? text.toUpperCase() : '', start: position, end });
		position = skipIgnored(sql, end);
	}

	return [...tokens, { kind: 'end', text: '', keyword: '', start: sql.length, end: sql.length }];
}

function skipIgnored(sql: string, start: number): number {
	let position: number = start;

	for (;;) {
		const end: number = sql.startsWith('/*', position)
			? findCommentEnd(sql, position)
			: (matchAt(skippedRegex, sql, position) ?? position);

		if (end === position) {
			return position;
		}

		position = end;
	}
}

function findCommentEnd(sql: string, start: number): number {
	const marks: RegExp = new RegExp(blockCommentMarkRegex);
	let depth = 0;

	marks.lastIndex = start;

	for (let mark = marks.exec(sql); mark; mark = marks.exec(sql)) {
		depth += mark[0] === '/*' ? 1 : -1;

		if (depth === 0) {
			return marks.lastIndex;
		}
	}

	return sql.length;
}

function scan(sql: string, start: number, previous: Token | undefined): Scanned {
	const character: string = sql[start];

	if (character >= '0' && character <= '9') {
		return scanNumber(sql, start, previous);
	}

	if (character === '.' && isFraction(sql, start, previous)) {
		return { kind: 'number', end: matchAt(fractionRegex, sql, start) ?? start + 1 };
	}

	if (quotes[character] !== undefined) {
		return scanQuoted(sql, start, quotes[character]);
	}

	if (matchAt(encodedStringStartRegex, sql, start) !== null) {
		const end: number | null = matchAt(encodedStringRegex, sql, start);

		return end === null ? { kind: 'error', end: sql.length } : { kind: 'string', end };
	}

	const tagEnd: number | null = matchAt(heredocTagRegex, sql, start);

	if (tagEnd !== null) {
		const tag: string = sql.slice(start, tagEnd);
		const close: number = sql.indexOf(tag, tagEnd);

		if (close !== -1) {
			return { kind: 'string', end: close + tag.length };
		}
	}

	if (character === '$' && !/\w/.test(sql[start + 1] ?? '')) {
		return { kind: 'symbol', end: start + 1 };
	}

	const wordEnd: number | null = matchAt(wordRegex, sql, start);

	if (wordEnd !== null) {
		return { kind: 'word', end: wordEnd };
	}

	const symbolEnd: number | null = matchAt(symbolRegex, sql, start);

	return symbolEnd === null
		? { kind: 'error', end: start + String.fromCodePoint(sql.codePointAt(start) ?? 0).length }
		: { kind: 'symbol', end: symbolEnd };
}

function isFraction(sql: string, start: number, previous: Token | undefined): boolean {
	const isNumeric: boolean = /\d/.test(sql[start + 1] ?? '');

	return (
		start === 0 ||
		(isNumeric && !(previous && (dotFollowerKinds.has(previous.kind) || dotFollowers.has(previous.text))))
	);
}

function scanNumber(sql: string, start: number, previous: Token | undefined): Scanned {
	const end: number =
		previous?.text === '.'
			? (matchAt(digitsRegex, sql, start) ?? start + 1)
			: (matchAt(hexNumberRegex, sql, start) ?? matchAt(numberRegex, sql, start) ?? start + 1);
	const tailEnd: number | null = matchAt(numericTailRegex, sql, end);

	if (tailEnd === null) {
		return { kind: 'number', end };
	}

	return { kind: /^[\w$]+$/.test(sql.slice(start, tailEnd)) ? 'word' : 'error', end: tailEnd };
}

function scanQuoted(sql: string, start: number, close: string): Scanned {
	const kind: TokenKind = close === "'" || close === '\u2019' ? 'string' : 'quoted';
	const isAscii: boolean = sql[start] === close;

	for (let position = start + 1; position < sql.length; position++) {
		if (isAscii && sql[position] === '\\') {
			position++;
		} else if (sql[position] === close) {
			if (!isAscii || sql[position + 1] !== close) {
				return { kind, end: position + 1 };
			}

			position++;
		}
	}

	return { kind: 'error', end: sql.length };
}

function matchAt(regex: RegExp, sql: string, position: number): number | null {
	regex.lastIndex = position;

	return regex.test(sql) ? regex.lastIndex : null;
}
