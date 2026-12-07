import { sequelError } from "../utility/errors";
import type { Maybe } from "../types/utility";

export type TokenKind = "word" | "quoted" | "number" | "string" | "hex" | "operator" | "parameter" | "eof";

export interface Token {
	kind: TokenKind;
	/** The token's text. For strings, the text without quotes and with escapes resolved. */
	value: string;
	/** `value` in upper case, for matching keywords. */
	upper: string;
	/** The 1-based character position in the source. */
	position: number;
	/** For `?` parameters: their 0-based order in the source. */
	index?: number;
}

// Byte codes, so the lexer compares numbers instead of building one-character strings.
const enum Byte {
	Tab = 9,
	Newline = 10,
	Return = 13,
	Space = 32,
	Bang = 33,
	DoubleQuote = 34,
	Hash = 35,
	Dollar = 36,
	Percent = 37,
	SingleQuote = 39,
	OpenParen = 40,
	CloseParen = 41,
	Star = 42,
	Plus = 43,
	Comma = 44,
	Minus = 45,
	Dot = 46,
	Slash = 47,
	Zero = 48,
	Nine = 57,
	Colon = 58,
	Semicolon = 59,
	Less = 60,
	Equals = 61,
	Greater = 62,
	Question = 63,
	UpperA = 65,
	UpperE = 69,
	UpperZ = 90,
	Backslash = 92,
	Underscore = 95,
	Backtick = 96,
	LowerA = 97,
	LowerE = 101,
	LowerZ = 122,
}

const escapes: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", "\\": "\\", "'": "'", '"': '"' };
const singleOperators = new Set<number>([
	Byte.Equals,
	Byte.Less,
	Byte.Greater,
	Byte.Plus,
	Byte.Minus,
	Byte.Star,
	Byte.Slash,
	Byte.Percent,
	Byte.OpenParen,
	Byte.CloseParen,
	Byte.Comma,
	Byte.Semicolon,
	Byte.Dot,
]);

function isDigit(code: Maybe<number>): boolean {
	return code !== undefined && code >= Byte.Zero && code <= Byte.Nine;
}

function isHexDigit(code: Maybe<number>): boolean {
	return (
		code !== undefined && ((code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102))
	);
}

function isWordStart(code: Maybe<number>): boolean {
	return (
		code !== undefined &&
		((code >= Byte.UpperA && code <= Byte.UpperZ) ||
			(code >= Byte.LowerA && code <= Byte.LowerZ) ||
			code === Byte.Underscore ||
			code >= 128)
	);
}

function isWordCharacter(code: Maybe<number>): boolean {
	return isWordStart(code) || isDigit(code) || code === Byte.Dollar;
}

/**
 * Splits SQL text into tokens. Handles `--`, `#` and `/* *\/` comments, `'single'` and `"double"` quoted strings
 * with `''` and backslash escapes, backtick-quoted identifiers, `?` and `:name` parameters.
 */
export class Lexer {
	private position = 1;
	private parameterIndex = 0;
	private readonly tokens: Token[] = [];
	private readonly length: number;

	constructor(private readonly source: string) {
		this.length = source.size();
	}

	public static tokenize(source: string): Token[] {
		return new Lexer(source).run();
	}

	public run(): Token[] {
		const source = this.source;
		while (this.position <= this.length) {
			const code = string.byte(source, this.position)[0];
			const following = string.byte(source, this.position + 1)[0];
			if (code === Byte.Space || code === Byte.Newline || code === Byte.Tab || code === Byte.Return) {
				this.position++;
			} else if ((code === Byte.Minus && following === Byte.Minus) || code === Byte.Hash) {
				const [newline] = source.find("\n", this.position, true);
				this.position = newline !== undefined ? newline + 1 : this.length + 1;
			} else if (code === Byte.Slash && following === Byte.Star) {
				const [, finish] = source.find("*/", this.position + 2, true);
				this.position = finish !== undefined ? finish + 1 : this.length + 1;
			} else if (
				code === 48 &&
				(following === 120 || following === 88) &&
				isHexDigit(string.byte(source, this.position + 2)[0])
			) {
				// 0x1F2E: a binary literal.
				const start = this.position;
				this.position += 2;
				while (isHexDigit(string.byte(source, this.position)[0])) this.position++;
				this.push("hex", source.sub(start + 2, this.position - 1), start);
			} else if ((code === 120 || code === 88) && following === Byte.SingleQuote) {
				// X'1F2E': a binary literal.
				const start = this.position;
				const [finish] = source.find("'", this.position + 2, true);
				if (finish === undefined)
					throw sequelError("ER_PARSE_ERROR", `Unterminated hex literal at position ${start}`);
				this.push("hex", source.sub(this.position + 2, finish - 1), start);
				this.position = finish + 1;
			} else if (isDigit(code) || (code === Byte.Dot && isDigit(following))) {
				this.readNumber();
			} else if (isWordStart(code)) {
				const start = this.position;
				this.push("word", this.readWord(), start);
			} else if (code === Byte.Backtick) {
				this.readQuoted(Byte.Backtick, "quoted", false);
			} else if (code === Byte.SingleQuote || code === Byte.DoubleQuote) {
				this.readQuoted(code, "string", true);
			} else if (code === Byte.Question) {
				this.push("parameter", "?", this.position, this.parameterIndex++);
				this.position++;
			} else if (code === Byte.Colon && isWordStart(following)) {
				const start = this.position++;
				this.push("parameter", this.readWord(), start);
			} else {
				this.readOperator(code, following);
			}
		}
		this.push("eof", "", this.position);
		return this.tokens;
	}

	private push(kind: TokenKind, value: string, position: number, index?: number): void {
		this.tokens.push({ kind, value, upper: kind === "word" ? value.upper() : value, position, index });
	}

	private readWord(): string {
		const start = this.position;
		while (this.position <= this.length && isWordCharacter(string.byte(this.source, this.position)[0]))
			this.position++;
		return this.source.sub(start, this.position - 1);
	}

	private skipDigits(): void {
		while (isDigit(string.byte(this.source, this.position)[0])) this.position++;
	}

	private readNumber(): void {
		const start = this.position;
		this.skipDigits();
		if (string.byte(this.source, this.position)[0] === Byte.Dot) {
			this.position++;
			this.skipDigits();
		}
		const exponent = string.byte(this.source, this.position)[0];
		if (exponent === Byte.LowerE || exponent === Byte.UpperE) {
			const sign = string.byte(this.source, this.position + 1)[0];
			const offset = sign === Byte.Plus || sign === Byte.Minus ? 2 : 1;
			if (isDigit(string.byte(this.source, this.position + offset)[0])) {
				this.position += offset;
				this.skipDigits();
			}
		}
		this.push("number", this.source.sub(start, this.position - 1), start);
	}

	/** Reads a quoted run. A doubled quote is a literal quote; backslash escapes apply to strings only. */
	private readQuoted(quote: number, kind: TokenKind, allowEscapes: boolean): void {
		const source = this.source;
		const start = this.position;
		const parts: string[] = [];
		let runStart = ++this.position;
		while (true) {
			if (this.position > this.length)
				throw sequelError(
					"ER_PARSE_ERROR",
					`Unterminated ${kind === "string" ? "string" : "identifier"} at position ${start}`,
				);
			const code = string.byte(source, this.position)[0];
			if (code === quote) {
				parts.push(source.sub(runStart, this.position - 1));
				if (string.byte(source, this.position + 1)[0] !== quote) {
					this.position++;
					break;
				}
				parts.push(string.char(quote));
				this.position += 2;
				runStart = this.position;
			} else if (allowEscapes && code === Byte.Backslash) {
				parts.push(source.sub(runStart, this.position - 1));
				const escaped = source.sub(this.position + 1, this.position + 1);
				parts.push(escapes[escaped] ?? escaped);
				this.position += 2;
				runStart = this.position;
			} else {
				this.position++;
			}
		}
		const text = parts.join("");
		this.tokens.push({ kind, value: text, upper: text.upper(), position: start });
	}

	private readOperator(code: Maybe<number>, following: Maybe<number>): void {
		const start = this.position;
		if (
			following === Byte.Equals &&
			(code === Byte.Less || code === Byte.Greater || code === Byte.Bang || code === Byte.Equals)
		) {
			this.position += 2;
			this.push("operator", code === Byte.Equals ? "=" : this.source.sub(start, start + 1), start);
		} else if (code === Byte.Less && following === Byte.Greater) {
			this.position += 2;
			this.push("operator", "<>", start);
		} else if (code !== undefined && singleOperators.has(code)) {
			this.position++;
			this.push("operator", string.char(code), start);
		} else {
			throw sequelError(
				"ER_PARSE_ERROR",
				`Unexpected character '${this.source.sub(start, start)}' at position ${start}`,
			);
		}
	}
}
