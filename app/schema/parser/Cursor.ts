/**
 * The current position in the tokens. All parse functions share one Cursor and move it forward:
 *
 *   is...       checks the next tokens and does not move
 *   take...     moves if the next tokens match, returns false or null if not
 *   expect...   moves if the next tokens match, fails if not
 *
 *   fail()       stops reading, up to the nearest attempt()
 *   attempt()    tries to read something. After a failure it moves back and returns null
 *   remember()   saves the result for this position, so that brackets inside brackets are not read again and again
 *
 * If `isTolerant` is true, parse functions may skip text. They report it with reportUnreadable().
 */
import type { Expression, Name, SourceRange, SubqueryExpression } from './ast';
import { tokenize, type Token } from './lexer';
import { unquote } from './text';

type Remembered<T> = {
	value: T | null;
	position: number;
	unreadable: SourceRange[];
};

export type Memory<T> = Map<number, Remembered<T>>;

class SyntaxFailure extends Error {}

const failure: SyntaxFailure = new SyntaxFailure('Unexpected token');
const phrases: Map<string, string[]> = new Map();

export function fail(): never {
	throw failure;
}

export class Cursor {
	readonly sql: string;
	readonly isTolerant: boolean;
	readonly operands: Memory<Expression> = new Map();
	readonly subqueries: Memory<SubqueryExpression> = new Map();
	unreadable: SourceRange[] = [];
	position = 0;
	private readonly tokens: Token[];

	constructor(sql: string, isTolerant: boolean) {
		this.sql = sql;
		this.isTolerant = isTolerant;
		this.tokens = tokenize(sql);
	}

	get current(): Token {
		return this.tokens[this.position];
	}

	get isAtEnd(): boolean {
		return this.current.kind === 'end' || this.isSymbol(';');
	}

	peek(offset: number): Token {
		return this.tokens[Math.min(this.position + offset, this.tokens.length - 1)];
	}

	advance(count: number = 1): void {
		this.position = Math.min(this.position + count, this.tokens.length - 1);
	}

	isSymbol(symbol: string, offset: number = 0): boolean {
		const token: Token = this.peek(offset);

		return token.kind === 'symbol' && token.text === symbol;
	}

	takeSymbol(symbol: string): boolean {
		const isTaken: boolean = this.isSymbol(symbol);

		if (isTaken) {
			this.advance();
		}

		return isTaken;
	}

	expectSymbol(symbol: string): void {
		if (!this.takeSymbol(symbol)) {
			fail();
		}
	}

	isKeyword(phrase: string, offset: number = 0): boolean {
		return splitPhrase(phrase).every((word, index) => this.peek(offset + index).keyword === word);
	}

	isAnyKeyword(candidates: readonly string[], offset: number = 0): boolean {
		return candidates.some((phrase) => this.isKeyword(phrase, offset));
	}

	takeKeyword(phrase: string): boolean {
		const isTaken: boolean = this.isKeyword(phrase);

		if (isTaken) {
			this.advance(splitPhrase(phrase).length);
		}

		return isTaken;
	}

	takeAnyKeyword<T extends string>(candidates: readonly T[]): T | null {
		return candidates.find((phrase) => this.takeKeyword(phrase)) ?? null;
	}

	expectKeyword(phrase: string): void {
		if (!this.takeKeyword(phrase)) {
			fail();
		}
	}

	expectAnyKeyword<T extends string>(candidates: readonly T[]): T {
		return this.takeAnyKeyword(candidates) ?? fail();
	}

	isName(offset: number = 0): boolean {
		const { kind, end, start }: Token = this.peek(offset);

		return kind === 'word' || (kind === 'quoted' && end - start > 2);
	}

	takeName(): Name | null {
		if (!this.isName()) {
			return null;
		}

		const { kind, text, start, end }: Token = this.current;
		const isQuoted: boolean = kind === 'quoted';

		this.advance();

		return { text: isQuoted ? unquote(text) : text, isQuoted, start, end };
	}

	expectName(): Name {
		return this.takeName() ?? fail();
	}

	takeString(): string | null {
		if (this.current.kind !== 'string') {
			return null;
		}

		const { text }: Token = this.current;

		this.advance();

		return unquote(text);
	}

	expectString(): string {
		return this.takeString() ?? fail();
	}

	parenthesized<T>(parse: () => T): T {
		this.expectSymbol('(');

		const content: T = parse();

		this.expectSymbol(')');

		return content;
	}

	list<T>(parseItem: () => T): T[] {
		const items: T[] = [];

		do {
			items.push(parseItem());
		} while (this.takeSymbol(','));

		return items;
	}

	rangeFrom(position: number): SourceRange {
		const { start }: Token = this.tokens[position];

		return { start, end: this.position > position ? this.tokens[this.position - 1].end : start };
	}

	attempt<T>(parse: () => T): T | null {
		const position: number = this.position;
		const unreadable: SourceRange[] = this.unreadable;

		try {
			return parse();
		} catch (error) {
			if (error !== failure) {
				throw error;
			}

			this.position = position;
			this.unreadable = unreadable;

			return null;
		}
	}

	remember<T extends SourceRange>(memory: Memory<T>, parse: () => T): T | null {
		const start: number = this.position;
		let known: Remembered<T> | undefined = memory.get(start);

		if (!known) {
			const reported: SourceRange[] = this.unreadable;

			this.unreadable = [];

			const value: T | null = this.attempt(parse);

			known = { value, position: this.position, unreadable: this.unreadable };
			this.unreadable = reported;
			memory.set(start, known);
		}

		this.position = known.position;

		if (known.unreadable.length > 0) {
			this.unreadable = [...this.unreadable, ...known.unreadable];
		}

		return known.value && { ...known.value };
	}

	reportUnreadable(range: SourceRange): void {
		this.unreadable = [...this.unreadable, range];
	}
}

function splitPhrase(phrase: string): string[] {
	const known: string[] | undefined = phrases.get(phrase);

	if (known) {
		return known;
	}

	const words: string[] = phrase.split(' ');

	phrases.set(phrase, words);

	return words;
}
