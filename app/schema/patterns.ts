/**
 * Patterns that ClickHouse matches with RE2, such as the names in COLUMNS('^price'). RegExp of JavaScript reads some of
 * them differently, `[[:alpha:]]` for example, and can be very slow on others. So they are always matched with RE2 here.
 *
 * A LIKE pattern becomes a regular expression first, after src/Common/likePatternToRegexp.cpp of ClickHouse
 * (Copyright 2016-2026 ClickHouse, Inc., Apache License 2.0): 'price\_%' is '^price_'.
 *
 * The result is null if ClickHouse cannot read the pattern either.
 */
import { RE2JS } from 're2js';

export type TextTest = (text: string) => boolean;

const specialCharacters: ReadonlySet<string> = new Set('^$.[|()?*+{');

export function createRegexTest(pattern: string): TextTest | null {
	try {
		const regex: RE2JS = RE2JS.compile(pattern);

		return (text) => regex.matcher(text).find();
	} catch {
		return null;
	}
}

export function createLikeTest(pattern: string, ignoresCase: boolean): TextTest | null {
	const regex: string | null = composeLikeRegex(pattern);

	return regex === null ? null : createRegexTest(`${ignoresCase ? '(?i)' : ''}${regex}`);
}

function composeLikeRegex(pattern: string): string | null {
	const start: number = pattern.match(/^%*/)?.[0].length ?? 0;
	let regex: string = start > 0 ? '' : '^';

	for (let position = start; position < pattern.length; position++) {
		const character: string = pattern[position];
		const next: string | undefined = pattern[position + 1];

		if (character === '%') {
			if (next === undefined) {
				return regex;
			}

			regex += '.*';
		} else if (character === '_') {
			regex += '.';
		} else if (character === '\\') {
			if (next === undefined) {
				return null;
			}

			const isEscape: boolean = '%_\\'.includes(next);

			regex += isEscape && next !== '\\' ? next : '\\\\';
			position += isEscape ? 1 : 0;
		} else {
			regex += specialCharacters.has(character) ? `\\${character}` : character;
		}
	}

	return `${regex}$`;
}
