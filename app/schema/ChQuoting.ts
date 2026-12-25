/**
 * Quoted text in ClickHouse SQL, where keywords and names must not be searched for:
 *
 *   'string'      with \' and '' escapes
 *   `identifier`  with \` and `` escapes
 *   "identifier"  with \" and "" escapes
 *
 * Comments, both line (--) and block, are treated the same way.
 *
 * `blankComments` knows every comment that ClickHouse does: --, //, `# ` and #! up to the end of the line, and block
 * comments, which may be nested. Nothing inside quotes or a $tag$heredoc$tag$ starts one.
 */

export type MaskedSql = {
	text: string;
	values: string[];
};

const quotedTokenRegex = /`(?:[^`\\]|\\.|``)*`|"(?:[^"\\]|\\.|"")*"|'(?:[^'\\]|\\.|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g;

const commentStartRegex =
	/('(?:[^'\\]|\\.|'')*'|`(?:[^`\\]|\\.|``)*`|"(?:[^"\\]|\\.|"")*"|\$(\w*)\$[\s\S]*?\$\2\$|[\p{L}\p{N}_$]+)|(?:--|\/\/|#!|# )[^\n]*|\/\*/gu;
const blockCommentMarkRegex = /\/\*|\*\//g;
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

export function blankComments(sql: string): string {
	const starts: RegExp = new RegExp(commentStartRegex);
	let result: string = '';
	let copied: number = 0;
	let match: RegExpExecArray | null = starts.exec(sql);

	while (match) {
		if (match[1] === undefined) {
			const end: number = match[0] === '/*' ? findBlockCommentEnd(sql, match.index) : starts.lastIndex;

			result += sql.slice(copied, match.index) + ' '.repeat(end - match.index);
			copied = end;
			starts.lastIndex = end;
		}

		match = starts.exec(sql);
	}

	return result + sql.slice(copied);
}

function findBlockCommentEnd(sql: string, start: number): number {
	const marks: RegExp = new RegExp(blockCommentMarkRegex);
	let depth: number = 0;

	marks.lastIndex = start;

	for (let mark = marks.exec(sql); mark; mark = marks.exec(sql)) {
		depth += mark[0] === '/*' ? 1 : -1;

		if (depth === 0) {
			return marks.lastIndex;
		}
	}

	return sql.length;
}

export function blankQuoted(sql: string): string {
	return sql.replace(quotedTokenRegex, (token) => ' '.repeat(token.length));
}
