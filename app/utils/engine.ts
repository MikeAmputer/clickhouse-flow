import type { EngineArgumentsStyle } from '@/app/config';

const engineOpeningRegex = /^\w+\s*\(/;
const argumentTokenRegex = /'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"|`(?:[^`\\]|\\.|``)*`|[()[\],]/g;
const enginesWithHiddenArgumentsRegex = /^(?:Replicated\w*|URL|File)$/;
const maxShownArguments = 2;

export type EngineRepresentation = {
	label: string;
	hiddenArguments: string[];
	rowArguments: string[];
};

type EngineCall = {
	text: string;
	arguments: string[];
};

export function getEngineRepresentation(
	engine: string,
	engineFull: string,
	style: EngineArgumentsStyle,
): EngineRepresentation {
	const call = parseEngineCall(engineFull);

	if (call == null) {
		return { label: engine, hiddenArguments: [], rowArguments: [] };
	}

	const fullLabel: EngineRepresentation = { label: call.text, hiddenArguments: [], rowArguments: [] };

	if (style === 'FULL') {
		return fullLabel;
	}

	if (style === 'ROWS') {
		return { label: engine, hiddenArguments: [], rowArguments: call.arguments };
	}

	const hideArguments =
		call.arguments.length > 0 &&
		(style === 'SHORTEN_ALL' ||
			call.arguments.length > maxShownArguments ||
			enginesWithHiddenArgumentsRegex.test(engine));

	return hideArguments ? { label: engine, hiddenArguments: call.arguments, rowArguments: [] } : fullLabel;
}

function parseEngineCall(engineFull: string): EngineCall | null {
	if (!engineOpeningRegex.test(engineFull)) {
		return null;
	}

	const callArguments: string[] = [];
	let argumentStart = 0;
	let depth = 0;

	const addArgument = (end: number): void => {
		const argument = engineFull.slice(argumentStart, end).trim();

		if (argument !== '') {
			callArguments.push(argument);
		}

		argumentStart = end + 1;
	};

	for (const match of engineFull.matchAll(argumentTokenRegex)) {
		const token = match[0];

		if (token === '(' || token === '[') {
			if (++depth === 1) {
				argumentStart = match.index + 1;
			}
		} else if (token === ')' || token === ']') {
			if (--depth === 0) {
				addArgument(match.index);

				return { text: engineFull.slice(0, match.index + 1), arguments: callArguments };
			}
		} else if (token === ',' && depth === 1) {
			addArgument(match.index);
		}
	}

	return null;
}
