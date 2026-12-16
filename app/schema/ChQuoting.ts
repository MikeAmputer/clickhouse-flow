/**
 * Quoted text in ClickHouse SQL, where keywords and names must not be searched for:
 *
 *   'string'      with \' and '' escapes
 *   `identifier`  with \` and `` escapes
 *   "identifier"  with \" and "" escapes
 *
 * Comments, both line (--) and block, are treated the same way.
 */

export type MaskedSql = {
	text: string;
	values: string[];
};

const quotedTokenRegex = /`(?:[^`\\]|\\.|``)*`|"(?:[^"\\]|\\.|"")*"|'(?:[^'\\]|\\.|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g;

const escapedCharacters: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', 0: '\0' };

export function unquote(token: string): string {
	const quote = token[0];

	return token
		.slice(1, -1)
		.replace(/\\([\s\S])|(['"`])\2/g, (match, escaped: string | undefined, doubled: string | undefined) => {
			if (escaped !== undefined) {
				return escapedCharacters[escaped] ?? escaped;
			}

			return doubled === quote ? quote : match;
		});
}

export function maskSql(sql: string): MaskedSql {
	const values: string[] = [];

	const text = sql.replace(quotedTokenRegex, (token) => {
		if (token.startsWith('-') || token.startsWith('/')) {
			return ' ';
		}

		const quote = token[0] === "'" ? "'" : '`';

		return `${quote}${values.push(unquote(token)) - 1}${quote}`;
	});

	return { text, values };
}

export function blankQuoted(sql: string): string {
	return sql.replace(quotedTokenRegex, (token) => ' '.repeat(token.length));
}
