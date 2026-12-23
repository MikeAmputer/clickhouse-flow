const tokenRegex = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],:]|[^\s{}[\],:"]+/g;
const openingRegex = /^[{[]$/;
const closingRegex = /^[}\]]$/;
const indent = '  ';

export function isJson(text: string): boolean {
	if (!/^\s*[{[]/.test(text)) {
		return false;
	}

	try {
		JSON.parse(text);

		return true;
	} catch {
		return false;
	}
}

export function formatJson(text: string): string {
	const tokens: string[] = text.match(tokenRegex) ?? [];
	let depth: number = 0;

	return tokens
		.map((token, index) => {
			const previous: string = tokens[index - 1] ?? '';
			const isFirst: boolean = openingRegex.test(previous);
			const isClosing: boolean = closingRegex.test(token);

			if (isClosing) {
				depth--;
			}

			const startsLine: boolean = isClosing ? !isFirst : isFirst || previous === ',';
			const lineStart: string = startsLine ? `\n${indent.repeat(depth)}` : '';

			if (openingRegex.test(token)) {
				depth++;
			}

			return `${lineStart}${token}${token === ':' ? ' ' : ''}`;
		})
		.join('');
}
