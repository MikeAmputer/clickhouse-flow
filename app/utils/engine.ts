const parenthesisOrQuotedTokenRegex = /'(?:[^'\\]|\\.|'')*'|`(?:[^`\\]|\\.|``)*`|[()]/g;

export function getEngineRepresentation(engine: string, engineFull: string): string {
	if (!/^\w+\s*\(/.test(engineFull)) {
		return engine;
	}

	let depth = 0;

	for (const match of engineFull.matchAll(parenthesisOrQuotedTokenRegex)) {
		if (match[0] === '(') {
			depth++;
		} else if (match[0] === ')' && --depth === 0) {
			return engineFull.slice(0, match.index + 1);
		}
	}

	return engine;
}
