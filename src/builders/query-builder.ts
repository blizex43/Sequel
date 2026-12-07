import type { SortDirection } from "../enums";
import { TableFormatter } from "../format/table-formatter";
import { compileStatement } from "../sql/compiler";
import { Parser } from "../sql/parser";
import type {
	Assignment,
	DeleteStatement,
	Expression,
	FormatOptions,
	InsertStatement,
	OrderTerm,
	QueryResult,
	Row,
	SelectColumn,
	SelectStatement,
	SqlParameters,
	UpdateStatement,
} from "../types/sequel-types";
import type { Maybe, StringKeys } from "../types/utility";
import type { RawSql } from "./expressions";
import { isFunction, isNumber, isObject, isString } from "../utility/t-isA";
import { toNumber } from "../utility/values";
import {
	bindParameters,
	comparison,
	normalizeParameters,
	resolveOperator,
	toColumnExpression,
	toExpression,
	type QueryRunner,
} from "./expressions";

type ColumnName<T> = StringKeys<T> | string;
type Condition<T extends object> = ColumnName<T> | Partial<T> | ((group: ConditionBuilder<T>) => void);
/** Column values to write. Any value can be `raw("...")` SQL instead. */
export type Assignable<T extends object> = { [K in keyof T]?: T[K] | RawSql };

function resolveDirection(direction: unknown): SortDirection {
	if (direction === false) return "DESC";
	if (isString(direction)) {
		const lower = direction.lower();
		if (lower === "desc" || lower === "descending" || lower === "down") return "DESC";
	}
	return "ASC";
}

/**
 * The `where` family, shared by SELECT, UPDATE and DELETE builders. Conditions chain with AND;
 * `orWhere` joins with OR. Every method returns the builder.
 */
export class ConditionBuilder<T extends object = Row> {
	protected condition: Maybe<Expression>;

	/** The combined condition so far, or `undefined` when there is none. */
	public getCondition(): Maybe<Expression> {
		return this.condition;
	}

	protected add(expression: Expression, joiner: "AND" | "OR" = "AND"): this {
		this.condition = this.condition
			? { kind: "binary", operator: joiner, left: this.condition, right: expression }
			: expression;
		return this;
	}

	private build(condition: Condition<T>, operatorOrValue: unknown, value: unknown): Maybe<Expression> {
		if (isFunction(condition)) {
			const group = new ConditionBuilder<T>();
			(<(group: ConditionBuilder<T>) => void>condition)(group);
			return group.condition;
		}
		if (isObject(condition)) {
			let combined: Maybe<Expression>;
			for (const [column, expected] of pairs(<Row>condition)) {
				const expression = comparison(<string>column, "=", expected);
				combined = combined
					? { kind: "binary", operator: "AND", left: combined, right: expression }
					: expression;
			}
			return combined;
		}
		const operator = resolveOperator(operatorOrValue);
		if (operator !== undefined) return comparison(<string>condition, operator, value);
		return comparison(<string>condition, "=", operatorOrValue);
	}

	/**
	 * Adds a condition. All of these work:
	 * - `where("coins", 100)`: equals
	 * - `where("coins", ">=", 100)`: any operator, including `"~="`, `"in"`, `"not like"`, `"between"`
	 * - `where({ name: "Alice", level: 3 })`: every pair must match
	 * - `where((group) => group.where("a", 1).orWhere("b", 2))`: a parenthesized group
	 * - `where("deletedAt", undefined)`: IS NULL
	 */
	public where(condition: Condition<T>, operatorOrValue?: unknown, value?: unknown): this {
		const expression = this.build(condition, operatorOrValue, value);
		return expression ? this.add(expression) : this;
	}

	public andWhere(condition: Condition<T>, operatorOrValue?: unknown, value?: unknown): this {
		return this.where(condition, operatorOrValue, value);
	}

	public orWhere(condition: Condition<T>, operatorOrValue?: unknown, value?: unknown): this {
		const expression = this.build(condition, operatorOrValue, value);
		return expression ? this.add(expression, "OR") : this;
	}

	public whereNot(condition: Condition<T>, operatorOrValue?: unknown, value?: unknown): this {
		const expression = this.build(condition, operatorOrValue, value);
		return expression ? this.add({ kind: "unary", operator: "NOT", operand: expression }) : this;
	}

	public whereIn(column: ColumnName<T>, values: unknown[]): this {
		return this.add(comparison(column, "IN", values));
	}

	public whereNotIn(column: ColumnName<T>, values: unknown[]): this {
		return this.add(comparison(column, "NOT IN", values));
	}

	public whereBetween(column: ColumnName<T>, low: unknown, high: unknown): this {
		return this.add(comparison(column, "BETWEEN", [low, high]));
	}

	public whereNotBetween(column: ColumnName<T>, low: unknown, high: unknown): this {
		return this.add(comparison(column, "NOT BETWEEN", [low, high]));
	}

	public whereNull(column: ColumnName<T>): this {
		return this.add(comparison(column, "IS", undefined));
	}

	public whereNotNull(column: ColumnName<T>): this {
		return this.add(comparison(column, "IS NOT", undefined));
	}

	/** `%` matches any text, `_` one character. Matching ignores case. */
	public whereLike(column: ColumnName<T>, pattern: string): this {
		return this.add(comparison(column, "LIKE", pattern));
	}

	public whereNotLike(column: ColumnName<T>, pattern: string): this {
		return this.add(comparison(column, "NOT LIKE", pattern));
	}

	/** A condition written in SQL: `whereRaw("coins > ? AND level < ?", [100, 10])`. */
	public whereRaw(text: string, parameters?: SqlParameters | unknown): this {
		return this.add(bindParameters(Parser.parseExpression(text), normalizeParameters(parameters)));
	}
}

/** Shared ORDER BY and LIMIT handling. */
abstract class SortableBuilder<T extends object> extends ConditionBuilder<T> {
	protected orderTerms: OrderTerm[] = [];
	protected limitCount: Maybe<number>;

	/** Sorts by a column. `direction` is `"ASC"` (default) or `"DESC"`, in any case. */
	public orderBy(column: ColumnName<T>, direction: SortDirection | string | boolean = "ASC"): this {
		this.orderTerms.push({ expression: toColumnExpression(column), direction: resolveDirection(direction) });
		return this;
	}

	public orderByDesc(column: ColumnName<T>): this {
		return this.orderBy(column, "DESC");
	}

	public limit(count: number): this {
		const value = toNumber(count);
		this.limitCount = value !== undefined ? math.max(0, math.floor(value)) : undefined;
		return this;
	}
}

/**
 * Builds a SELECT. Finish with `run()` for the rows, `first()`, `count()`, or `toSQL()` for the text.
 */
export class SelectBuilder<T extends object = Row> extends SortableBuilder<T> {
	private columns: SelectColumn[] = [];
	private distinctRows = false;
	private groupTerms: Expression[] = [];
	private havingCondition = new ConditionBuilder<T>();
	private offsetCount: Maybe<number>;

	constructor(
		private readonly runner: QueryRunner,
		public readonly tableName: string,
	) {
		super();
	}

	/**
	 * Picks columns. Plain names, `"*"`, and SQL like `"COUNT(*) AS total"` or `"coins * 2 AS doubled"` all work.
	 * With no columns the query selects `*`.
	 */
	public select(...columns: (ColumnName<T> | "*")[]): this {
		for (const column of columns) {
			if (column === "*") {
				this.columns.push({ expression: { kind: "star" } });
			} else if (column.match("^[%a_][%w_]*$")[0] !== undefined) {
				this.columns.push({ expression: { kind: "column", name: column } });
			} else {
				const parsed = <SelectStatement>Parser.parse(`SELECT ${column}`)[0];
				for (const selected of parsed.columns) this.columns.push(selected);
			}
		}
		return this;
	}

	/** Adds a computed column: `selectAs("coins * 2", "doubled")`. */
	public selectAs(expression: string, alias: string): this {
		this.columns.push({ expression: toColumnExpression(expression), alias });
		return this;
	}

	public distinct(enabled: boolean = true): this {
		this.distinctRows = enabled;
		return this;
	}

	public groupBy(...columns: ColumnName<T>[]): this {
		for (const column of columns) this.groupTerms.push(toColumnExpression(column));
		return this;
	}

	/** A condition on grouped rows: `groupBy("team").having("COUNT(*)", ">", 5)`. */
	public having(condition: Condition<T>, operatorOrValue?: unknown, value?: unknown): this {
		this.havingCondition.where(condition, operatorOrValue, value);
		return this;
	}

	public offset(count: number): this {
		const value = toNumber(count);
		this.offsetCount = value !== undefined ? math.max(0, math.floor(value)) : undefined;
		return this;
	}

	/** Returns page `page` (starting at 1) of `perPage` rows. */
	public page(page: number, perPage: number = 25): this {
		const size = math.max(1, math.floor(toNumber(perPage) ?? 25));
		this.limit(size);
		return this.offset((math.max(1, math.floor(toNumber(page) ?? 1)) - 1) * size);
	}

	public toStatement(): SelectStatement {
		return {
			kind: "SELECT",
			table: this.tableName,
			columns: this.columns.size() > 0 ? [...this.columns] : [{ expression: { kind: "star" } }],
			distinct: this.distinctRows,
			where: this.condition,
			groupBy: [...this.groupTerms],
			having: this.havingCondition.getCondition(),
			orderBy: [...this.orderTerms],
			limit: this.limitCount !== undefined ? { kind: "literal", value: this.limitCount } : undefined,
			offset: this.offsetCount !== undefined ? { kind: "literal", value: this.offsetCount } : undefined,
		};
	}

	public toSQL(): string {
		return compileStatement(this.toStatement());
	}

	/** Runs the query and returns the full result: rows, columns and timing. */
	public async execute(): Promise<QueryResult<T>> {
		return <QueryResult<T>>await this.runner.execute(this.toStatement());
	}

	/** Runs the query and returns the rows. */
	public async run(): Promise<T[]> {
		return (await this.execute()).rows;
	}

	/** The first matching row, or `undefined`. */
	public async first(): Promise<Maybe<T>> {
		const statement = this.toStatement();
		statement.limit = { kind: "literal", value: 1 };
		return <Maybe<T>>(await this.runner.execute(statement)).rows[0];
	}

	/** One column's values from every matching row. */
	public async pluck(column: ColumnName<T>): Promise<unknown[]> {
		const statement = this.toStatement();
		statement.columns = [{ expression: toColumnExpression(column), alias: "value" }];
		return (await this.runner.execute(statement)).rows.map((row) => row.value);
	}

	public async exists(): Promise<boolean> {
		return (await this.first()) !== undefined;
	}

	private async aggregate(name: string, column: Maybe<string>): Promise<number> {
		const statement = this.toStatement();
		statement.columns = [
			{
				expression: {
					kind: "call",
					name,
					args: [column !== undefined && column !== "*" ? toColumnExpression(column) : { kind: "star" }],
				},
				alias: "value",
			},
		];
		statement.orderBy = [];
		statement.limit = undefined;
		statement.offset = undefined;
		const value = (await this.runner.execute(statement)).rows[0]?.value;
		return isNumber(value) ? value : 0;
	}

	public count(column?: ColumnName<T>): Promise<number> {
		return this.aggregate("COUNT", column);
	}

	public sum(column: ColumnName<T>): Promise<number> {
		return this.aggregate("SUM", column);
	}

	public avg(column: ColumnName<T>): Promise<number> {
		return this.aggregate("AVG", column);
	}

	public min(column: ColumnName<T>): Promise<number> {
		return this.aggregate("MIN", column);
	}

	public max(column: ColumnName<T>): Promise<number> {
		return this.aggregate("MAX", column);
	}

	/** Runs the query and formats the rows as a text table. */
	public async format(options?: FormatOptions): Promise<string> {
		return TableFormatter.fromResult(await this.execute(), options).build();
	}
}

/**
 * Builds an INSERT from one row or a list of rows. Missing columns get their DEFAULT.
 */
export class InsertBuilder<T extends object = Row> {
	private ignoreDuplicates = false;
	private duplicateAssignments: Maybe<Assignment[]>;
	private readonly rows: Partial<T>[];

	constructor(
		private readonly runner: QueryRunner,
		public readonly tableName: string,
		rows: Partial<T> | Partial<T>[],
	) {
		// A single row and a list of rows are both fine.
		this.rows =
			(<unknown[]>rows)[0] !== undefined || (<unknown[]>rows).size() > 0
				? <Partial<T>[]>rows
				: [<Partial<T>>rows];
	}

	/** Skips rows whose primary key already exists instead of failing (INSERT IGNORE). */
	public ignore(enabled: boolean = true): this {
		this.ignoreDuplicates = enabled;
		return this;
	}

	/**
	 * When a row's primary key already exists, update it instead (an upsert). Pass the columns to copy from the
	 * new row, a record of values to set, or nothing to copy every column given.
	 */
	public onDuplicateKeyUpdate(update?: Assignable<T> | ColumnName<T>[]): this {
		const assignments: Assignment[] = [];
		const valuesOf = (column: string): Expression => ({
			kind: "call",
			name: "VALUES",
			args: [{ kind: "column", name: column }],
		});
		if (update === undefined) {
			for (const column of this.columnNames()) assignments.push({ column, value: valuesOf(column) });
		} else if ((<unknown[]>update)[0] !== undefined && isString((<unknown[]>update)[0])) {
			for (const column of <string[]>update) assignments.push({ column, value: valuesOf(column) });
		} else {
			for (const [column, value] of pairs(<Row>update))
				assignments.push({ column: <string>column, value: toExpression(value) });
		}
		this.duplicateAssignments = assignments;
		return this;
	}

	private columnNames(): string[] {
		const seen = new Set<string>();
		const columns: string[] = [];
		for (const row of this.rows)
			for (const [column] of pairs(<Row>row))
				if (!seen.has(<string>column)) {
					seen.add(<string>column);
					columns.push(<string>column);
				}
		columns.sort();
		return columns;
	}

	public toStatement(): InsertStatement {
		const columns = this.columnNames();
		return {
			kind: "INSERT",
			table: this.tableName,
			columns,
			rows: this.rows.map((row) => columns.map((column) => toExpression((<Row>row)[column]))),
			onDuplicate: this.duplicateAssignments,
			ignore: this.ignoreDuplicates,
		};
	}

	public toSQL(): string {
		return compileStatement(this.toStatement());
	}

	/** Runs the insert. `insertId` holds the first AUTO_INCREMENT value it generated. */
	public run(): Promise<QueryResult> {
		return this.runner.execute(this.toStatement());
	}
}

/**
 * Builds an UPDATE. Without a `where`, every row changes, as in SQL.
 */
export class UpdateBuilder<T extends object = Row> extends SortableBuilder<T> {
	private readonly assignments: Assignment[] = [];

	constructor(
		private readonly runner: QueryRunner,
		public readonly tableName: string,
		values?: Assignable<T>,
	) {
		super();
		if (values) this.set(values);
	}

	/** `set({ coins: 10 })` or `set("coins", 10)`. Use `raw("coins + 1")` for SQL expressions. */
	public set(values: Assignable<T> | ColumnName<T>, value?: unknown): this {
		if (isString(values)) {
			this.assignments.push({ column: values, value: toExpression(value) });
		} else {
			for (const [column, assigned] of pairs(<Row>values))
				this.assignments.push({ column: <string>column, value: toExpression(assigned) });
		}
		return this;
	}

	public increment(column: ColumnName<T>, amount: number = 1): this {
		this.assignments.push({
			column,
			value: {
				kind: "binary",
				operator: "+",
				left: { kind: "column", name: column },
				right: { kind: "literal", value: amount },
			},
		});
		return this;
	}

	public decrement(column: ColumnName<T>, amount: number = 1): this {
		return this.increment(column, -amount);
	}

	public toStatement(): UpdateStatement {
		return {
			kind: "UPDATE",
			table: this.tableName,
			assignments: [...this.assignments],
			where: this.condition,
			orderBy: [...this.orderTerms],
			limit: this.limitCount !== undefined ? { kind: "literal", value: this.limitCount } : undefined,
		};
	}

	public toSQL(): string {
		return compileStatement(this.toStatement());
	}

	/** Runs the update. `affectedRows` counts rows that changed; `matchedRows` counts rows the WHERE matched. */
	public run(): Promise<QueryResult> {
		return this.runner.execute(this.toStatement());
	}
}

/**
 * Builds a DELETE. Without a `where`, every row is deleted, as in SQL.
 */
export class DeleteBuilder<T extends object = Row> extends SortableBuilder<T> {
	constructor(
		private readonly runner: QueryRunner,
		public readonly tableName: string,
	) {
		super();
	}

	public toStatement(): DeleteStatement {
		return {
			kind: "DELETE",
			table: this.tableName,
			where: this.condition,
			orderBy: [...this.orderTerms],
			limit: this.limitCount !== undefined ? { kind: "literal", value: this.limitCount } : undefined,
		};
	}

	public toSQL(): string {
		return compileStatement(this.toStatement());
	}

	public run(): Promise<QueryResult> {
		return this.runner.execute(this.toStatement());
	}
}

/**
 * The entry point for building queries on one table: `db.table("users").where("coins", ">", 10).run()`.
 */
export class TableQuery<T extends object = Row> {
	constructor(
		private readonly runner: QueryRunner,
		public readonly name: string,
	) {}

	public select(...columns: (ColumnName<T> | "*")[]): SelectBuilder<T> {
		return new SelectBuilder<T>(this.runner, this.name).select(...columns);
	}

	public where(condition: Condition<T>, operatorOrValue?: unknown, value?: unknown): SelectBuilder<T> {
		return new SelectBuilder<T>(this.runner, this.name).where(condition, operatorOrValue, value);
	}

	public orderBy(column: ColumnName<T>, direction?: SortDirection | string | boolean): SelectBuilder<T> {
		return new SelectBuilder<T>(this.runner, this.name).orderBy(column, direction);
	}

	public insert(rows: Partial<T> | Partial<T>[]): InsertBuilder<T> {
		return new InsertBuilder<T>(this.runner, this.name, rows);
	}

	/** Inserts rows, updating any whose primary key already exists. */
	public upsert(rows: Partial<T> | Partial<T>[]): Promise<QueryResult> {
		return new InsertBuilder<T>(this.runner, this.name, rows).onDuplicateKeyUpdate().run();
	}

	public update(values?: Assignable<T>): UpdateBuilder<T> {
		return new UpdateBuilder<T>(this.runner, this.name, values);
	}

	public delete(): DeleteBuilder<T> {
		return new DeleteBuilder<T>(this.runner, this.name);
	}

	/** Every row. */
	public all(): Promise<T[]> {
		return new SelectBuilder<T>(this.runner, this.name).run();
	}

	/** The first row matching a condition, e.g. `first({ userId: player.UserId })`. */
	public first(condition?: Condition<T>, operatorOrValue?: unknown, value?: unknown): Promise<Maybe<T>> {
		const builder = new SelectBuilder<T>(this.runner, this.name);
		if (condition !== undefined) builder.where(condition, operatorOrValue, value);
		return builder.first();
	}

	public count(condition?: Condition<T>, operatorOrValue?: unknown, value?: unknown): Promise<number> {
		const builder = new SelectBuilder<T>(this.runner, this.name);
		if (condition !== undefined) builder.where(condition, operatorOrValue, value);
		return builder.count();
	}

	public truncate(): Promise<QueryResult> {
		return this.runner.execute({ kind: "TRUNCATE", table: this.name });
	}

	public drop(ifExists: boolean = true): Promise<QueryResult> {
		return this.runner.execute({ kind: "DROP_TABLE", table: this.name, ifExists });
	}

	public describe(): Promise<QueryResult> {
		return this.runner.execute({ kind: "DESCRIBE", table: this.name });
	}

	/** Every row, as a text table. */
	public async format(options?: FormatOptions): Promise<string> {
		return new SelectBuilder<T>(this.runner, this.name).format(options);
	}
}
