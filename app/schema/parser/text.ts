/**
 * Removes and adds quotes. `unquote` reads escapes like parseComplexEscapeSequence of ClickHouse
 * (src/IO/ReadHelpers.cpp):
 *
 *   \b \f \n \r \t \0 \a \v \e     control characters
 *   \xHH                           a byte
 *   \N                             nothing
 *   \\ \' \" \` \/ \=              the character
 *   \ and any other character      both characters, so that regular expressions keep their backslashes
 *   two quotes in a row            one quote
 */

const escapeRegex = /((?:\\x[\da-fA-F]{2})+)|\\([\s\S])|(['"`])\3/g;
const encodedStringRegex = /^[xXbB]'/;
const controlCharacters: Readonly<Record<string, string>> = {
	a: '\u0007',
	b: '\b',
	e: '\u001B',
	f: '\f',
	n: '\n',
	r: '\r',
	t: '\t',
	v: '\v',
	0: '\0',
	N: '',
};
const plainEscapes: ReadonlySet<string> = new Set(['\\', "'", '"', '`', '/', '=']);

export function unquote(token: string): string {
	const quote: string = token[0];

	if (quote === '$') {
		const tagLength: number = token.indexOf('$', 1) + 1;

		return token.slice(tagLength, -tagLength);
	}

	if (encodedStringRegex.test(token)) {
		return /^x/i.test(token) ? decodeBytes(token.slice(2, -1), 16) : decodeBytes(token.slice(2, -1), 2);
	}

	const content: string = token.slice(1, -1);

	if (quote === '\u2018' || quote === '\u201C') {
		return content;
	}

	return content.replace(
		escapeRegex,
		(match, bytes: string | undefined, escaped: string | undefined, doubled: string | undefined) => {
			if (bytes !== undefined) {
				return decodeBytes(bytes.replaceAll('\\x', ''), 16);
			}

			if (escaped !== undefined) {
				return controlCharacters[escaped] ?? (plainEscapes.has(escaped) ? escaped : match);
			}

			return doubled === quote ? quote : match;
		},
	);
}

export function quoteIdentifier(name: string): string {
	return `\`${name.replace(/[\\`]/g, '\\$&')}\``;
}

export function quoteString(value: string): string {
	return `'${value.replace(/[\\']/g, '\\$&')}'`;
}

function decodeBytes(digits: string, radix: 2 | 16): string {
	const size: number = radix === 16 ? 2 : 8;
	const padded: string = digits.padStart(Math.ceil(digits.length / size) * size, '0');
	const bytes: number[] = Array.from({ length: padded.length / size }, (_, index) =>
		parseInt(padded.slice(index * size, (index + 1) * size), radix),
	);

	try {
		return decodeURIComponent(bytes.map((byte) => `%${byte.toString(16).padStart(2, '0')}`).join(''));
	} catch {
		return String.fromCharCode(...bytes);
	}
}
