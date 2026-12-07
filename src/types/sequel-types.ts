import type {
	ArithmeticOperator,
	ComparisonOperator,
	DataType,
	FormatStyle,
	LogicalOperator,
	SortDirection,
	StatementKind,
	StorageFormat,
} from "../enums";
import type { StorageAdapter } from "../adapters/adapter";
import type { Maybe } from "./utility";

/** A value that can be stored in a column. `undefined` is SQL `NULL`. */
export type SQLValue = string | number | boolean | Vector3 | Vector2 | Color3 | CFrame | object;

/** A row: column name to value. Columns that are `NULL` are absent, since Luau tables can't hold `nil`. */
export type Row = Record<string, unknown>;

/** Values for `?` placeholders (an array) or `:name` placeholders (a record). */
export type SqlParameters = unknown[] | Record<string, unknown>;

/** A query with its parameters, as made by the `sql` template tag. */
export interface SqlQuery {
	readonly text: string;
	readonly parameters: unknown[];
}

/** SQL text, a `SqlQuery`, or a ModuleScript (such as a compiled `.sql.ts` file) that returns either. */
export type SqlSource = string | SqlQuery | ModuleScript;

// Expressions

export type BinaryOperator = LogicalOperator | ComparisonOperator | ArithmeticOperator;

export interface LiteralExpression {
	kind: "literal";
	value: unknown;
}

export interface ColumnExpression {
	kind: "column";
	name: string;
	table?: string;
}

export interface ParameterExpression {
	kind: "parameter";
	index?: number;
	name?: string;
}

export interface StarExpression {
	kind: "star";
}

export interface BinaryExpression {
	kind: "binary";
	operator: BinaryOperator;
	left: Expression;
	right: Expression;
}

export interface UnaryExpression {
	kind: "unary";
	operator: "NOT" | "-";
	operand: Expression;
}

export interface CallExpression {
	kind: "call";
	name: string;
	args: Expression[];
	distinct?: boolean;
}

export interface InExpression {
	kind: "in";
	target: Expression;
	list: Expression[];
	negated: boolean;
}

export interface BetweenExpression {
	kind: "between";
	target: Expression;
	low: Expression;
	high: Expression;
	negated: boolean;
}

export interface NullCheckExpression {
	kind: "null-check";
	target: Expression;
	negated: boolean;
}

export interface LikeExpression {
	kind: "like";
	target: Expression;
	pattern: Expression;
	negated: boolean;
}

export type Expression =
	| LiteralExpression
	| ColumnExpression
	| ParameterExpression
	| StarExpression
	| BinaryExpression
	| UnaryExpression
	| CallExpression
	| InExpression
	| BetweenExpression
	| NullCheckExpression
	| LikeExpression;

// Statements

export interface ColumnDefinition {
	name: string;
	type: DataType;
	length?: number;
	primaryKey: boolean;
	autoIncrement: boolean;
	notNull: boolean;
	unique: boolean;
	/** Stored encoded, the same way row values are. */
	defaultValue?: unknown;
	/** A DEFAULT clause that hasn't been evaluated yet. Resolved into `defaultValue` when the statement runs. */
	defaultExpression?: Expression;
	hidden?: boolean;
}

export interface SelectColumn {
	expression: Expression;
	alias?: string;
}

export interface OrderTerm {
	expression: Expression;
	direction: SortDirection;
}

export interface Assignment {
	column: string;
	value: Expression;
}

export interface SelectStatement {
	kind: "SELECT";
	table?: string;
	columns: SelectColumn[];
	distinct: boolean;
	where?: Expression;
	groupBy: Expression[];
	having?: Expression;
	orderBy: OrderTerm[];
	limit?: Expression;
	offset?: Expression;
}

export interface InsertStatement {
	kind: "INSERT";
	table: string;
	columns?: string[];
	rows: Expression[][];
	onDuplicate?: Assignment[];
	ignore: boolean;
}

export interface UpdateStatement {
	kind: "UPDATE";
	table: string;
	assignments: Assignment[];
	where?: Expression;
	orderBy: OrderTerm[];
	limit?: Expression;
}

export interface DeleteStatement {
	kind: "DELETE";
	table: string;
	where?: Expression;
	orderBy: OrderTerm[];
	limit?: Expression;
}

/**
 * Where a table's columns come from in `CREATE TABLE ... LIKE`: a template name (from `IMPORT` or `db.define`),
 * a `?`/`:name` parameter holding the data, or the data itself (from builders).
 */
export interface TemplateReference {
	name?: string;
	parameter?: ParameterExpression;
	value?: object;
}

export interface CreateTableStatement {
	kind: "CREATE_TABLE";
	table: string;
	ifNotExists: boolean;
	columns: ColumnDefinition[];
	primaryKey?: string;
	uniqueKeys: string[];
	shards?: number;
	/** Columns to infer from a data template, one per key, with the template's values as defaults. */
	like?: TemplateReference;
	/** `SESSION_LOCK`: rows can only be written by the server holding their lock (`LOCK table KEY value`). */
	sessionLock?: boolean;
	/** `STORAGE = JSON | COMPACT | PACKED`: how the table's shards are saved. */
	storage?: StorageFormat;
}

/** `LOCK players KEY ? [WAIT n | NOWAIT]`: takes the session lock on one row's key. */
export interface LockStatement {
	kind: "LOCK";
	table: string;
	key: Expression;
	/** Seconds to wait for another server to release it. `undefined` uses the `lockWait` option; -1 waits forever. */
	wait?: Expression;
}

/** `UNLOCK players KEY ?`, or `UNLOCK ALL` / `UNLOCK TABLES` to release every lock this server holds. */
export interface UnlockStatement {
	kind: "UNLOCK";
	table?: string;
	key?: Expression;
}

/** `IMPORT name [AS alias] FROM 'path'` or `IMPORT * AS alias FROM 'path'`: loads a template from a ModuleScript. */
export interface ImportStatement {
	kind: "IMPORT";
	/** The export to take from the module, or `undefined` for the whole module (`IMPORT *`). */
	exportName?: string;
	/** The name the template is registered under. */
	alias: string;
	/** A path such as `'ReplicatedStorage/Shared/PlayerData'`, or a parameter holding a ModuleScript or table. */
	path?: string;
	parameter?: ParameterExpression;
}

export interface DropTableStatement {
	kind: "DROP_TABLE";
	table: string;
	ifExists: boolean;
}

export interface TruncateStatement {
	kind: "TRUNCATE";
	table: string;
}

export type AlterAction =
	| { action: "ADD"; column: ColumnDefinition }
	| { action: "DROP"; column: string }
	| { action: "RENAME_COLUMN"; from: string; to: string }
	| { action: "MODIFY"; column: ColumnDefinition }
	| { action: "RENAME_TABLE"; to: string }
	| { action: "ADD_LIKE"; template: TemplateReference }
	| { action: "SESSION_LOCK"; enabled: boolean }
	| { action: "STORAGE"; format: StorageFormat };

export interface AlterTableStatement {
	kind: "ALTER_TABLE";
	table: string;
	actions: AlterAction[];
}

export interface ShowTablesStatement {
	kind: "SHOW_TABLES";
	like?: string;
}

export interface DescribeStatement {
	kind: "DESCRIBE";
	table: string;
}

export interface ShowCreateTableStatement {
	kind: "SHOW_CREATE_TABLE";
	table: string;
}

export interface TransactionStatement {
	kind: "BEGIN" | "COMMIT" | "ROLLBACK";
}

export type Statement =
	| SelectStatement
	| InsertStatement
	| UpdateStatement
	| DeleteStatement
	| CreateTableStatement
	| DropTableStatement
	| TruncateStatement
	| AlterTableStatement
	| ShowTablesStatement
	| DescribeStatement
	| ShowCreateTableStatement
	| TransactionStatement
	| ImportStatement
	| LockStatement
	| UnlockStatement;

// Storage

export interface TableSchema {
	name: string;
	columns: ColumnDefinition[];
	primaryKey: string;
	/** The next value an AUTO_INCREMENT column will get. */
	autoIncrement: number;
	shards: number;
	/** Writes need this server to hold the row's session lock. */
	sessionLock?: boolean;
	/** How shards are saved. Missing means JSON (tables made before storage formats existed). */
	storage?: StorageFormat;
	createdAt: number;
	updatedAt: number;
	version: number;
}

export interface Catalog {
	tables: string[];
	/** Migration name to the unix time it finished; -1 while a server is running it. */
	migrations: Record<string, number>;
}

// Results

export interface QueryResult<T extends object = Row> {
	kind: StatementKind;
	/** Rows returned by SELECT, SHOW and DESCRIBE. Empty for other statements. */
	rows: T[];
	/** Column names in display order. */
	columns: string[];
	/** Rows inserted, changed or deleted. INSERT ... ON DUPLICATE KEY UPDATE counts 2 per updated row, like MySQL. */
	affectedRows: number;
	/** Rows matched by an UPDATE's WHERE clause, changed or not. */
	matchedRows?: number;
	/** The first AUTO_INCREMENT value an INSERT generated. */
	insertId?: number;
	/** Seconds the statement took. */
	elapsed: number;
	warnings: string[];
}

// Options

export interface SequelOptions {
	/** Where data is stored: a `DataStoreAdapter`, `FirebaseAdapter`, `MemoryAdapter`, or your own. */
	adapter: StorageAdapter;
	/** The database name. Every key Sequel writes starts with it, so one DataStore can hold several databases. */
	name?: string;
	/** How many keys each table's rows are spread across. More shards means smaller keys and fewer write conflicts. */
	shards?: number;
	maxShards?: number;
	/** Seconds to reuse rows this server has read before reading them again. 0 always reads fresh. */
	cacheLifetime?: number;
	/** Seconds to reuse table schemas before reading them again. */
	schemaCacheLifetime?: number;
	/** Reject values that don't fit a column (too long, wrong type) instead of converting them. */
	strict?: boolean;
	/** Print every statement and how long it took. */
	verbose?: boolean;
	parseCacheSize?: number;
	/** Seconds a session lock lasts without a heartbeat. A crashed server's locks free up after this long. */
	lockLifetime?: number;
	/** Seconds between lock refreshes. Keep it well under `lockLifetime`. */
	lockHeartbeat?: number;
	/** Seconds `LOCK` waits for another server's lock by default. */
	lockWait?: number;
	/** Seconds between attempts while waiting for a lock. */
	lockRetryInterval?: number;
	/** Release every lock when the server shuts down. On by default. */
	releaseLocksOnClose?: boolean;
	/** The storage format for new tables that don't say `STORAGE = ...`. Default `"COMPACT"`. */
	storage?: StorageFormat;
}

export interface ResolvedSequelOptions {
	adapter: StorageAdapter;
	name: string;
	shards: number;
	maxShards: number;
	cacheLifetime: number;
	schemaCacheLifetime: number;
	strict: boolean;
	verbose: boolean;
	parseCacheSize: number;
	lockLifetime: number;
	lockHeartbeat: number;
	lockWait: number;
	lockRetryInterval: number;
	releaseLocksOnClose: boolean;
	storage: StorageFormat;
}

export interface FormatOptions {
	style?: FormatStyle;
	maxColumnWidth?: number;
	nullText?: string;
	footer?: boolean;
}

export type PrimaryKeyValue = Maybe<string | number>;
