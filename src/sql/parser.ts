import {
	dataTypeAliases,
	reservedWords,
	storageFormats,
	type ComparisonOperator,
	type SortDirection,
	type StorageFormat,
} from "../enums";
import { fromHex } from "../utility/bytes";
import type {
	AlterAction,
	AlterTableStatement,
	Assignment,
	ColumnDefinition,
	CreateTableStatement,
	DeleteStatement,
	Expression,
	ImportStatement,
	InsertStatement,
	LockStatement,
	OrderTerm,
	SelectColumn,
	SelectStatement,
	Statement,
	TemplateReference,
	UnlockStatement,
	UpdateStatement,
} from "../types/sequel-types";
import type { Maybe } from "../types/utility";
import { sequelError } from "../utility/errors";
import { Lexer, type Token } from "./lexer";

const reservedSet = new Set<string>(reservedWords);
const comparisonSet = new Set<string>(["=", "!=", "<>", "<", "<=", ">", ">="]);

/**
 * A recursive-descent parser for Sequel's SQL dialect (a MySQL subset).
 * `Parser.parse(text)` returns every statement in `text`, split on `;`.
 */
export class Parser {
	private index = 0;

	constructor(private readonly tokens: Token[]) {}

	public static parse(source: string): Statement[] {
		return new Parser(Lexer.tokenize(source)).parseStatements();
	}

	/** Parses a single expression, such as the text given to `whereRaw`. */
	public static parseExpression(source: string): Expression {
		const parser = new Parser(Lexer.tokenize(source));
		const expression = parser.readExpression();
		if (parser.peek().kind !== "eof") throw parser.error();
		return expression;
	}

	public parseStatements(): Statement[] {
		const statements: Statement[] = [];
		while (true) {
			while (this.acceptOperator(";"));
			if (this.peek().kind === "eof") break;
			statements.push(this.parseStatement());
			if (!this.acceptOperator(";") && this.peek().kind !== "eof") throw this.error();
		}
		return statements;
	}

	// Token helpers

	private peek(offset: number = 0): Token {
		return this.tokens[math.min(this.index + offset, this.tokens.size() - 1)];
	}

	private advance(): Token {
		const token = this.peek();
		if (token.kind !== "eof") this.index++;
		return token;
	}

	private isWord(word: string, offset: number = 0): boolean {
		const token = this.peek(offset);
		return token.kind === "word" && token.upper === word;
	}

	private acceptWord(...words: string[]): Maybe<string> {
		const token = this.peek();
		if (token.kind !== "word") return undefined;
		for (const word of words) {
			if (token.upper === word) {
				this.index++;
				return word;
			}
		}
		return undefined;
	}

	private expectWord(...words: string[]): string {
		const word = this.acceptWord(...words);
		if (word === undefined) throw this.error(`Expected ${words.join(" or ")}`);
		return word;
	}

	private isOperator(operator: string, offset: number = 0): boolean {
		const token = this.peek(offset);
		return token.kind === "operator" && token.value === operator;
	}

	private acceptOperator(operator: string): boolean {
		if (!this.isOperator(operator)) return false;
		this.index++;
		return true;
	}

	private expectOperator(operator: string): void {
		if (!this.acceptOperator(operator)) throw this.error(`Expected '${operator}'`);
	}

	private identifier(): string {
		const token = this.peek();
		if (token.kind === "quoted" || (token.kind === "word" && !reservedSet.has(token.upper))) {
			this.index++;
			return token.value;
		}
		throw this.error("Expected a name");
	}

	private isIdentifier(): boolean {
		const token = this.peek();
		return token.kind === "quoted" || (token.kind === "word" && !reservedSet.has(token.upper));
	}

	private number(): number {
		const token = this.advance();
		if (token.kind !== "number") throw this.error("Expected a number", token);
		return tonumber(token.value)!;
	}

	public error(message?: string, token: Token = this.peek()): string {
		const near = token.kind === "eof" ? "end of input" : `'${token.value}'`;
		return sequelError(
			"ER_PARSE_ERROR",
			`You have an error in your SQL syntax${message !== undefined ? ` (${message})` : ""} near ${near} at position ${token.position}`,
		);
	}

	// Statements

	private parseStatement(): Statement {
		const token = this.peek();
		if (token.kind !== "word") throw this.error();
		switch (token.upper) {
			case "SELECT":
				return this.parseSelect();
			case "INSERT":
				return this.parseInsert();
			case "UPDATE":
				return this.parseUpdate();
			case "DELETE":
				return this.parseDelete();
			case "CREATE":
				return this.parseCreateTable();
			case "DROP":
				return this.parseDropTable();
			case "TRUNCATE":
				this.advance();
				this.acceptWord("TABLE");
				return { kind: "TRUNCATE", table: this.identifier() };
			case "ALTER":
				return this.parseAlterTable();
			case "IMPORT":
				return this.parseImport();
			case "LOCK":
				return this.parseLock();
			case "UNLOCK":
				return this.parseUnlock();
			case "SHOW":
				return this.parseShow();
			case "DESCRIBE":
			case "DESC":
			case "EXPLAIN":
				this.advance();
				return { kind: "DESCRIBE", table: this.identifier() };
			case "BEGIN":
				this.advance();
				this.acceptWord("WORK");
				return { kind: "BEGIN" };
			case "START":
				this.advance();
				this.expectWord("TRANSACTION");
				return { kind: "BEGIN" };
			case "COMMIT":
				this.advance();
				this.acceptWord("WORK");
				return { kind: "COMMIT" };
			case "ROLLBACK":
				this.advance();
				this.acceptWord("WORK");
				return { kind: "ROLLBACK" };
		}
		throw this.error("Unknown statement");
	}

	private parseSelect(): SelectStatement {
		this.expectWord("SELECT");
		const distinct = this.acceptWord("DISTINCT") !== undefined;
		if (!distinct) this.acceptWord("ALL");

		const columns: SelectColumn[] = [];
		do {
			if (this.acceptOperator("*")) {
				columns.push({ expression: { kind: "star" } });
				continue;
			}
			const expression = this.readExpression();
			let alias: Maybe<string>;
			if (this.acceptWord("AS")) {
				alias = this.peek().kind === "string" ? this.advance().value : this.identifier();
			} else if (this.isIdentifier()) {
				alias = this.identifier();
			}
			columns.push({ expression, alias });
		} while (this.acceptOperator(","));

		const statement: SelectStatement = { kind: "SELECT", columns, distinct, groupBy: [], orderBy: [] };
		if (this.acceptWord("FROM")) statement.table = this.identifier();
		if (this.acceptWord("WHERE")) statement.where = this.readExpression();
		if (this.acceptWord("GROUP")) {
			this.expectWord("BY");
			do statement.groupBy.push(this.readExpression());
			while (this.acceptOperator(","));
		}
		if (this.acceptWord("HAVING")) statement.having = this.readExpression();
		statement.orderBy = this.parseOrderBy();
		this.parseLimit(statement);
		return statement;
	}

	private parseOrderBy(): OrderTerm[] {
		const terms: OrderTerm[] = [];
		if (!this.acceptWord("ORDER")) return terms;
		this.expectWord("BY");
		do {
			const expression = this.readExpression();
			const direction = <SortDirection>(this.acceptWord("ASC", "DESC") ?? "ASC");
			terms.push({ expression, direction });
		} while (this.acceptOperator(","));
		return terms;
	}

	private parseLimit(statement: { limit?: Expression; offset?: Expression }): void {
		if (!this.acceptWord("LIMIT")) return;
		const first = this.readExpression();
		if (this.acceptOperator(",")) {
			statement.offset = first;
			statement.limit = this.readExpression();
		} else {
			statement.limit = first;
			if (this.acceptWord("OFFSET")) statement.offset = this.readExpression();
		}
	}

	private parseInsert(): InsertStatement {
		this.expectWord("INSERT");
		const ignore = this.acceptWord("IGNORE") !== undefined;
		this.acceptWord("INTO");
		const statement: InsertStatement = { kind: "INSERT", table: this.identifier(), rows: [], ignore };

		if (this.acceptWord("SET")) {
			const assignments = this.parseAssignments();
			statement.columns = assignments.map((assignment) => assignment.column);
			statement.rows.push(assignments.map((assignment) => assignment.value));
		} else {
			if (this.isOperator("(")) {
				this.expectOperator("(");
				statement.columns = [];
				do statement.columns.push(this.identifier());
				while (this.acceptOperator(","));
				this.expectOperator(")");
			}
			this.expectWord("VALUES", "VALUE");
			do {
				this.expectOperator("(");
				const values: Expression[] = [];
				if (!this.isOperator(")")) {
					do values.push(this.readExpression());
					while (this.acceptOperator(","));
				}
				this.expectOperator(")");
				statement.rows.push(values);
			} while (this.acceptOperator(","));
		}

		if (this.acceptWord("ON")) {
			this.expectWord("DUPLICATE");
			this.expectWord("KEY");
			this.expectWord("UPDATE");
			statement.onDuplicate = this.parseAssignments();
		}
		return statement;
	}

	private parseAssignments(): Assignment[] {
		const assignments: Assignment[] = [];
		do {
			const column = this.identifier();
			this.expectOperator("=");
			assignments.push({ column, value: this.readExpression() });
		} while (this.acceptOperator(","));
		return assignments;
	}

	private parseUpdate(): UpdateStatement {
		this.expectWord("UPDATE");
		const tableName = this.identifier();
		this.expectWord("SET");
		const statement: UpdateStatement = {
			kind: "UPDATE",
			table: tableName,
			assignments: this.parseAssignments(),
			orderBy: [],
		};
		if (this.acceptWord("WHERE")) statement.where = this.readExpression();
		statement.orderBy = this.parseOrderBy();
		this.parseLimit(statement);
		return statement;
	}

	private parseDelete(): DeleteStatement {
		this.expectWord("DELETE");
		this.expectWord("FROM");
		const statement: DeleteStatement = { kind: "DELETE", table: this.identifier(), orderBy: [] };
		if (this.acceptWord("WHERE")) statement.where = this.readExpression();
		statement.orderBy = this.parseOrderBy();
		this.parseLimit(statement);
		return statement;
	}

	private parseCreateTable(): CreateTableStatement {
		this.expectWord("CREATE");
		this.expectWord("TABLE");
		let ifNotExists = false;
		if (this.acceptWord("IF")) {
			this.expectWord("NOT");
			this.expectWord("EXISTS");
			ifNotExists = true;
		}
		const statement: CreateTableStatement = {
			kind: "CREATE_TABLE",
			table: this.identifier(),
			ifNotExists,
			columns: [],
			uniqueKeys: [],
		};

		// CREATE TABLE players LIKE playerData [(extra columns)]: columns come from a data template.
		if (this.acceptWord("LIKE")) statement.like = this.parseTemplateReference();
		if (statement.like === undefined || this.isOperator("(")) this.parseTableElements(statement);

		// Table options: SHARDS = n is Sequel's; others (ENGINE, CHARSET...) are read and ignored.
		while (this.peek().kind === "word") {
			const option = this.advance().upper;
			if (option === "DEFAULT") continue;
			if (option === "SESSION_LOCK" || (option === "SESSION" && this.acceptWord("LOCK"))) {
				statement.sessionLock = this.parseSwitch();
				continue;
			}
			this.acceptOperator("=");
			if (option === "SHARDS") {
				statement.shards = this.number();
			} else if (option === "STORAGE" || option === "FORMAT" || option === "ROW_FORMAT") {
				const value = this.parseStorageFormat();
				if (value !== undefined) statement.storage = value;
			} else {
				this.advance();
			}
		}
		return statement;
	}

	/** A template name, or a `?`/`:name` parameter holding the template data. */
	private parseTemplateReference(): TemplateReference {
		const token = this.peek();
		if (token.kind === "parameter") {
			this.advance();
			return {
				parameter:
					token.value === "?"
						? { kind: "parameter", index: token.index }
						: { kind: "parameter", name: token.value },
			};
		}
		return { name: this.identifier() };
	}

	/** An optional `= ON | OFF | 1 | 0 | TRUE | FALSE` after a switch option; bare means on. */
	private parseSwitch(): boolean {
		const explicit = this.acceptOperator("=");
		const token = this.peek();
		const isValue =
			token.kind === "number" ||
			(token.kind === "word" &&
				(token.upper === "ON" || token.upper === "OFF" || token.upper === "TRUE" || token.upper === "FALSE"));
		if (!isValue) {
			if (explicit) throw this.error("Expected ON or OFF");
			return true;
		}
		this.advance();
		if (token.kind === "number") return token.value !== "0";
		return token.upper === "ON" || token.upper === "TRUE";
	}

	/** JSON, COMPACT or PACKED, as a word or a string. MySQL's ROW_FORMAT values that aren't Sequel's are ignored. */
	private parseStorageFormat(): Maybe<StorageFormat> {
		const token = this.advance();
		const value = token.kind === "string" ? token.value.upper() : token.upper;
		if (value === "JSON" || value === "DYNAMIC" || value === "DEFAULT")
			return value === "JSON" ? "JSON" : undefined;
		if (value === "COMPACT") return "COMPACT";
		if (value === "PACKED" || value === "BINARY" || value === "COMPRESSED") return "PACKED";
		if (token.kind === "word" && storageFormats.includes(<StorageFormat>value)) return <StorageFormat>value;
		return undefined;
	}

	private parseLock(): LockStatement {
		this.expectWord("LOCK");
		this.acceptWord("TABLE", "ROW");
		const tableName = this.identifier();
		this.acceptWord("ROW");
		this.expectWord("KEY");
		const statement: LockStatement = { kind: "LOCK", table: tableName, key: this.readExpression() };
		if (this.acceptWord("NOWAIT")) statement.wait = { kind: "literal", value: 0 };
		else if (this.acceptWord("WAIT")) {
			statement.wait =
				this.acceptWord("FOREVER") !== undefined ? { kind: "literal", value: -1 } : this.readExpression();
		}
		return statement;
	}

	private parseUnlock(): UnlockStatement {
		this.expectWord("UNLOCK");
		if (this.acceptWord("ALL", "TABLES")) return { kind: "UNLOCK" };
		this.acceptWord("TABLE", "ROW");
		const tableName = this.identifier();
		this.acceptWord("ROW");
		this.expectWord("KEY");
		return { kind: "UNLOCK", table: tableName, key: this.readExpression() };
	}

	private parseImport(): ImportStatement {
		this.expectWord("IMPORT");
		let exportName: Maybe<string>;
		let alias: string;
		if (this.acceptOperator("*")) {
			this.expectWord("AS");
			alias = this.identifier();
		} else {
			exportName = this.identifier();
			alias = this.acceptWord("AS") !== undefined ? this.identifier() : exportName;
		}
		this.expectWord("FROM");
		const source = this.peek();
		if (source.kind === "string") {
			this.advance();
			return { kind: "IMPORT", exportName, alias, path: source.value };
		}
		if (source.kind === "parameter") {
			const reference = this.parseTemplateReference();
			return { kind: "IMPORT", exportName, alias, parameter: reference.parameter };
		}
		throw this.error("Expected a module path in quotes, or a parameter");
	}

	private parseTableElements(statement: CreateTableStatement): void {
		this.expectOperator("(");
		do {
			if (this.acceptWord("PRIMARY")) {
				this.expectWord("KEY");
				const keys = this.parseNameList();
				if (keys.size() !== 1) throw this.error("Sequel tables have a single-column primary key");
				statement.primaryKey = keys[0];
			} else if (this.acceptWord("UNIQUE")) {
				this.acceptWord("KEY", "INDEX");
				if (this.isIdentifier()) this.identifier();
				for (const key of this.parseNameList()) statement.uniqueKeys.push(key);
			} else if (this.acceptWord("KEY", "INDEX")) {
				// Plain indexes don't change how Sequel stores rows: read and ignore them so MySQL schemas paste in.
				if (this.isIdentifier()) this.identifier();
				this.parseNameList();
			} else {
				statement.columns.push(this.parseColumnDefinition());
			}
		} while (this.acceptOperator(","));
		this.expectOperator(")");
	}

	private parseNameList(): string[] {
		const names: string[] = [];
		this.expectOperator("(");
		do names.push(this.identifier());
		while (this.acceptOperator(","));
		this.expectOperator(")");
		return names;
	}

	private parseColumnDefinition(): ColumnDefinition {
		const name = this.identifier();
		const typeToken = this.advance();
		const dataType = typeToken.kind === "word" ? dataTypeAliases[typeToken.upper] : undefined;
		if (dataType === undefined) throw this.error(`Unknown column type for '${name}'`, typeToken);

		const column: ColumnDefinition = {
			name,
			type: dataType,
			primaryKey: false,
			autoIncrement: false,
			notNull: false,
			unique: false,
		};
		if (this.acceptOperator("(")) {
			column.length = this.number();
			if (this.acceptOperator(",")) this.number();
			this.expectOperator(")");
		}
		this.acceptWord("UNSIGNED");

		while (true) {
			if (this.acceptWord("PRIMARY")) {
				this.expectWord("KEY");
				column.primaryKey = true;
			} else if (this.acceptWord("AUTO_INCREMENT", "AUTOINCREMENT")) {
				column.autoIncrement = true;
			} else if (this.acceptWord("NOT")) {
				this.expectWord("NULL");
				column.notNull = true;
			} else if (this.acceptWord("NULL")) {
				column.notNull = false;
			} else if (this.acceptWord("UNIQUE")) {
				this.acceptWord("KEY");
				column.unique = true;
			} else if (this.acceptWord("DEFAULT")) {
				column.defaultExpression = this.parseUnary();
			} else if (this.acceptWord("COMMENT")) {
				this.advance();
			} else {
				break;
			}
		}
		return column;
	}

	private parseDropTable(): Statement {
		this.expectWord("DROP");
		this.expectWord("TABLE");
		let ifExists = false;
		if (this.acceptWord("IF")) {
			this.expectWord("EXISTS");
			ifExists = true;
		}
		return { kind: "DROP_TABLE", table: this.identifier(), ifExists };
	}

	private parseAlterTable(): AlterTableStatement {
		this.expectWord("ALTER");
		this.expectWord("TABLE");
		const statement: AlterTableStatement = { kind: "ALTER_TABLE", table: this.identifier(), actions: [] };
		do {
			for (const action of this.parseAlterAction()) statement.actions.push(action);
		} while (this.acceptOperator(","));
		return statement;
	}

	private parseAlterAction(): AlterAction[] {
		if (this.acceptWord("ADD")) {
			// ADD COLUMNS LIKE playerData: adds every template key that isn't a column yet.
			if (this.isWord("LIKE") || (this.isWord("COLUMNS") && this.isWord("LIKE", 1))) {
				this.acceptWord("COLUMNS");
				this.expectWord("LIKE");
				return [{ action: "ADD_LIKE", template: this.parseTemplateReference() }];
			}
			this.acceptWord("COLUMN");
			return [{ action: "ADD", column: this.parseColumnDefinition() }];
		}
		if (this.isWord("STORAGE") || this.isWord("ROW_FORMAT")) {
			const word = this.advance();
			this.acceptOperator("=");
			const format = this.parseStorageFormat();
			if (format === undefined) throw this.error("Expected JSON, COMPACT or PACKED", word);
			return [{ action: "STORAGE", format }];
		}
		if (this.isWord("SESSION_LOCK") || (this.isWord("SESSION") && this.isWord("LOCK", 1))) {
			this.advance();
			if (this.isWord("LOCK")) this.advance();
			return [{ action: "SESSION_LOCK", enabled: this.parseSwitch() }];
		}
		if (this.acceptWord("DROP")) {
			this.acceptWord("COLUMN");
			return [{ action: "DROP", column: this.identifier() }];
		}
		if (this.acceptWord("MODIFY")) {
			this.acceptWord("COLUMN");
			return [{ action: "MODIFY", column: this.parseColumnDefinition() }];
		}
		if (this.acceptWord("CHANGE")) {
			this.acceptWord("COLUMN");
			const from = this.identifier();
			const column = this.parseColumnDefinition();
			const actions: AlterAction[] = [];
			if (from !== column.name) actions.push({ action: "RENAME_COLUMN", from, to: column.name });
			actions.push({ action: "MODIFY", column });
			return actions;
		}
		if (this.acceptWord("RENAME")) {
			if (this.acceptWord("COLUMN")) {
				const from = this.identifier();
				this.expectWord("TO");
				return [{ action: "RENAME_COLUMN", from, to: this.identifier() }];
			}
			this.acceptWord("TO", "AS");
			return [{ action: "RENAME_TABLE", to: this.identifier() }];
		}
		throw this.error("Expected ADD, DROP, MODIFY, CHANGE or RENAME");
	}

	private parseShow(): Statement {
		this.expectWord("SHOW");
		if (this.acceptWord("TABLES")) {
			if (this.acceptWord("LIKE")) {
				const pattern = this.advance();
				if (pattern.kind !== "string") throw this.error("Expected a string", pattern);
				return { kind: "SHOW_TABLES", like: pattern.value };
			}
			return { kind: "SHOW_TABLES" };
		}
		if (this.acceptWord("COLUMNS", "FIELDS")) {
			this.expectWord("FROM", "IN");
			return { kind: "DESCRIBE", table: this.identifier() };
		}
		if (this.acceptWord("CREATE")) {
			this.expectWord("TABLE");
			return { kind: "SHOW_CREATE_TABLE", table: this.identifier() };
		}
		throw this.error("Expected TABLES, COLUMNS or CREATE TABLE");
	}

	// Expressions, lowest precedence first

	public readExpression(): Expression {
		return this.parseOr();
	}

	private parseOr(): Expression {
		let left = this.parseAnd();
		while (this.acceptWord("OR")) left = { kind: "binary", operator: "OR", left, right: this.parseAnd() };
		return left;
	}

	private parseAnd(): Expression {
		let left = this.parseNot();
		while (this.acceptWord("AND")) left = { kind: "binary", operator: "AND", left, right: this.parseNot() };
		return left;
	}

	private parseNot(): Expression {
		if (this.acceptWord("NOT")) return { kind: "unary", operator: "NOT", operand: this.parseNot() };
		return this.parsePredicate();
	}

	private parsePredicate(): Expression {
		const target = this.parseAdditive();
		const token = this.peek();

		if (token.kind === "operator" && comparisonSet.has(token.value)) {
			this.advance();
			return {
				kind: "binary",
				operator: <ComparisonOperator>token.value,
				left: target,
				right: this.parseAdditive(),
			};
		}
		if (this.acceptWord("IS")) {
			const negated = this.acceptWord("NOT") !== undefined;
			this.expectWord("NULL");
			return { kind: "null-check", target, negated };
		}

		const negated =
			this.isWord("NOT") && (this.isWord("IN", 1) || this.isWord("BETWEEN", 1) || this.isWord("LIKE", 1));
		if (negated) this.advance();

		if (this.acceptWord("IN")) {
			this.expectOperator("(");
			const list: Expression[] = [];
			do list.push(this.readExpression());
			while (this.acceptOperator(","));
			this.expectOperator(")");
			return { kind: "in", target, list, negated };
		}
		if (this.acceptWord("BETWEEN")) {
			const low = this.parseAdditive();
			this.expectWord("AND");
			return { kind: "between", target, low, high: this.parseAdditive(), negated };
		}
		if (this.acceptWord("LIKE")) return { kind: "like", target, pattern: this.parseAdditive(), negated };
		if (negated) throw this.error();
		return target;
	}

	private parseAdditive(): Expression {
		let left = this.parseMultiplicative();
		while (this.isOperator("+") || this.isOperator("-")) {
			const operator = <"+" | "-">this.advance().value;
			left = { kind: "binary", operator, left, right: this.parseMultiplicative() };
		}
		return left;
	}

	private parseMultiplicative(): Expression {
		let left = this.parseUnary();
		while (true) {
			if (this.isOperator("*") || this.isOperator("/") || this.isOperator("%")) {
				const operator = <"*" | "/" | "%">this.advance().value;
				left = { kind: "binary", operator, left, right: this.parseUnary() };
			} else if (this.acceptWord("MOD")) {
				left = { kind: "binary", operator: "%", left, right: this.parseUnary() };
			} else {
				return left;
			}
		}
	}

	private parseUnary(): Expression {
		if (this.acceptOperator("-")) {
			const operand = this.parseUnary();
			if (operand.kind === "literal" && typeIs(operand.value, "number"))
				return { kind: "literal", value: -operand.value };
			return { kind: "unary", operator: "-", operand };
		}
		if (this.acceptOperator("+")) return this.parseUnary();
		return this.parsePrimary();
	}

	private parsePrimary(): Expression {
		const token = this.peek();
		switch (token.kind) {
			case "number":
				this.advance();
				return { kind: "literal", value: tonumber(token.value) };
			case "string":
				this.advance();
				return { kind: "literal", value: token.value };
			case "hex": {
				this.advance();
				const bytes = fromHex(token.value);
				if (bytes === undefined) throw this.error("Invalid hex literal", token);
				return { kind: "literal", value: bytes };
			}
			case "parameter":
				this.advance();
				return token.value === "?"
					? { kind: "parameter", index: token.index }
					: { kind: "parameter", name: token.value };
			case "operator":
				if (token.value === "(") {
					this.advance();
					const expression = this.readExpression();
					this.expectOperator(")");
					return expression;
				}
				break;
			case "word":
				if (token.upper === "NULL") {
					this.advance();
					return { kind: "literal", value: undefined };
				}
				if (token.upper === "TRUE" || token.upper === "FALSE") {
					this.advance();
					return { kind: "literal", value: token.upper === "TRUE" };
				}
				if (this.isOperator("(", 1)) return this.parseCall();
				return this.parseColumn();
			case "quoted":
				return this.parseColumn();
		}
		throw this.error();
	}

	private parseCall(): Expression {
		const name = this.advance().upper;
		this.expectOperator("(");
		if (name === "COUNT" && this.acceptOperator("*")) {
			this.expectOperator(")");
			return { kind: "call", name, args: [{ kind: "star" }] };
		}
		const distinct = this.acceptWord("DISTINCT") !== undefined;
		const args: Expression[] = [];
		if (!this.isOperator(")")) {
			do args.push(this.readExpression());
			while (this.acceptOperator(","));
		}
		this.expectOperator(")");
		return { kind: "call", name, args, distinct: distinct || undefined };
	}

	private parseColumn(): Expression {
		const token = this.advance();
		if (token.kind === "word" && reservedSet.has(token.upper)) throw this.error(undefined, token);
		if (this.acceptOperator(".")) {
			if (this.acceptOperator("*")) return { kind: "star" };
			return { kind: "column", table: token.value, name: this.identifier() };
		}
		return { kind: "column", name: token.value };
	}
}
