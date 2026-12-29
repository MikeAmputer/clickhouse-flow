import type { EngineArgumentsStyle } from '@/app/config';
import type { TableEntry } from '@/app/schema/SchemaModel';
import { textOf, tokenize, type FunctionCall } from '@/app/schema/parser';

const enginesWithHiddenArgumentsRegex = /^(?:Replicated\w*|URL|File|S3)$/;
const maxShownArguments = 2;

export type EngineRepresentation = {
	label: string;
	hiddenArguments: string[];
	rowArguments: string[];
};

export function getEngineRepresentation(
	{ table: { engine, createCommand }, definition }: Pick<TableEntry, 'table' | 'definition'>,
	style: EngineArgumentsStyle,
): EngineRepresentation {
	const call: FunctionCall | null = definition.storage?.engine ?? null;

	if (!call?.arguments) {
		return { label: engine, hiddenArguments: [], rowArguments: [] };
	}

	const callArguments: string[] = call.arguments.map((argument) => textOf(createCommand, argument));
	const fullLabel: EngineRepresentation = {
		label: `${call.name}${createCommand.slice(call.nameRange.end, call.end)}`,
		hiddenArguments: [],
		rowArguments: [],
	};

	if (style === 'FULL') {
		return fullLabel;
	}

	if (style === 'ROWS') {
		return { label: engine, hiddenArguments: [], rowArguments: callArguments };
	}

	const hideArguments =
		callArguments.length > 0 &&
		(style === 'SHORTEN_ALL' ||
			callArguments.length > maxShownArguments ||
			enginesWithHiddenArgumentsRegex.test(engine));

	return hideArguments ? { label: engine, hiddenArguments: callArguments, rowArguments: [] } : fullLabel;
}

export function stripOuterParentheses(expression: string): string {
	let depth = 0;

	for (const { text, kind, start } of tokenize(expression)) {
		if (kind === 'symbol' && text === '(') {
			depth++;
		} else if (kind === 'symbol' && text === ')') {
			depth--;
		}

		if (depth === 0) {
			return start > 0 && start === expression.length - 1 ? expression.slice(1, -1) : expression;
		}
	}

	return expression;
}
