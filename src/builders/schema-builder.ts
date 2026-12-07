import Object from "@rbxts/object-utils";
import { dataTypeAliases, type DataType, type StorageFormat } from "../enums";
import { compileStatement } from "../sql/compiler";
import type {
	AlterAction,
	AlterTableStatement,
	ColumnDefinition,
	CreateTableStatement,
	QueryResult,
	TemplateReference,
} from "../types/sequel-types";
import type { Maybe } from "../types/utility";
import { sequelError } from "../utility/errors";
import { isString } from "../utility/t-isA";
import { toExpression, type QueryRunner } from "./expressions";

/**
 * Configures one column. Every method returns the column, so calls chain:
 * `columns.varchar("name", 32).notNull().unique()`.
 */
export class ColumnBuilder {
	constructor(public readonly definition: ColumnDefinition) {}

	public primaryKey(): this {
		this.definition.primaryKey = true;
		this.definition.notNull = true;
		return this;
	}

	public autoIncrement(): this {
		this.definition.autoIncrement = true;
		return this;
	}

	public notNull(): this {
		this.definition.notNull = true;
		return this;
	}

	public nullable(): this {
		this.definition.notNull = false;
		return this;
	}

	public unique(): this {
		this.definition.unique = true;
		return this;
	}

	/** The value new rows get when they don't set this column. Any value works, including Roblox types and tables. */
	public defaultTo(value: unknown): this {
		this.definition.defaultExpression = toExpression(value);
		return this;
	}

	public length(length: number): this {
		this.definition.length = math.floor(length);
		return this;
	}
}

/** Reads a type name forgivingly: any case and any alias the SQL parser accepts (`"integer"`, `"string"`, `"bool"`...). */
export function resolveDataType(dataType: string): DataType {
	const resolved = dataTypeAliases[dataType.upper()];
	if (resolved === undefined) throw sequelError("ER_PARSE_ERROR", `Unknown column type '${dataType}'`);
	return resolved;
}

/** The typed column methods shared by `createTable` and `alterTable`. */
abstract class ColumnFactory {
	protected abstract addColumn(definition: ColumnDefinition): ColumnBuilder;

	/** Adds a column of any type: `column("spawn", "Vector3")`, `column("name", "varchar", 32)`. */
	public column(name: string, dataType: DataType | string, length?: number): ColumnBuilder {
		const resolved = resolveDataType(dataType);
		return this.addColumn({
			name,
			type: resolved === "TEXT" && length !== undefined ? "VARCHAR" : resolved,
			length,
			primaryKey: false,
			autoIncrement: false,
			notNull: false,
			unique: false,
		});
	}

	/** An INT primary key that numbers itself: the usual `id` column. */
	public increments(name: string = "id"): ColumnBuilder {
		return this.column(name, "INT").primaryKey().autoIncrement();
	}

	public int(name: string): ColumnBuilder {
		return this.column(name, "INT");
	}

	public integer(name: string): ColumnBuilder {
		return this.column(name, "INT");
	}

	public number(name: string): ColumnBuilder {
		return this.column(name, "NUMBER");
	}

	public float(name: string): ColumnBuilder {
		return this.column(name, "NUMBER");
	}

	public varchar(name: string, length: number = 255): ColumnBuilder {
		return this.column(name, "VARCHAR", length);
	}

	public string(name: string, length?: number): ColumnBuilder {
		return length !== undefined ? this.column(name, "VARCHAR", length) : this.column(name, "TEXT");
	}

	public char(name: string, length: number = 1): ColumnBuilder {
		return this.column(name, "CHAR", length);
	}

	public text(name: string): ColumnBuilder {
		return this.column(name, "TEXT");
	}

	public boolean(name: string): ColumnBuilder {
		return this.column(name, "BOOLEAN");
	}

	public json(name: string): ColumnBuilder {
		return this.column(name, "JSON");
	}

	/** Raw bytes (a Luau buffer). `maxBytes` caps the size, like VARBINARY(n). */
	public blob(name: string, maxBytes?: number): ColumnBuilder {
		return this.column(name, "BLOB", maxBytes);
	}

	/** Raw bytes with a size cap, like MySQL's VARBINARY(n). */
	public varbinary(name: string, maxBytes: number): ColumnBuilder {
		return this.column(name, "BLOB", maxBytes);
	}

	public buffer(name: string, maxBytes?: number): ColumnBuilder {
		return this.column(name, "BLOB", maxBytes);
	}

	/** Unix time in seconds. DateTime values are converted when stored. */
	public datetime(name: string): ColumnBuilder {
		return this.column(name, "DATETIME");
	}

	public timestamp(name: string): ColumnBuilder {
		return this.column(name, "DATETIME");
	}

	public vector3(name: string): ColumnBuilder {
		return this.column(name, "VECTOR3");
	}

	public vector2(name: string): ColumnBuilder {
		return this.column(name, "VECTOR2");
	}

	public color3(name: string): ColumnBuilder {
		return this.column(name, "COLOR3");
	}

	public cframe(name: string): ColumnBuilder {
		return this.column(name, "CFRAME");
	}
}

/** The columns of a new table. */
export class TableBuilder extends ColumnFactory {
	public readonly columns: ColumnDefinition[] = [];
	public primaryKeyName: Maybe<string>;
	public readonly uniqueKeys: string[] = [];
	public shardCount: Maybe<number>;

	protected addColumn(definition: ColumnDefinition): ColumnBuilder {
		this.columns.push(definition);
		return new ColumnBuilder(definition);
	}

	/** Makes an existing column the primary key. */
	public primaryKey(name: string): this {
		this.primaryKeyName = name;
		return this;
	}

	public unique(name: string): this {
		this.uniqueKeys.push(name);
		return this;
	}

	/** How many keys this table's rows are spread across. */
	public shards(count: number): this {
		this.shardCount = count;
		return this;
	}
}

/** Builds a CREATE TABLE. */
export class CreateTableBuilder {
	private readonly definition = new TableBuilder();
	private onlyIfMissing = false;
	private template: Maybe<TemplateReference>;
	private locked = false;
	private format: Maybe<StorageFormat>;

	constructor(
		private readonly runner: QueryRunner,
		public readonly tableName: string,
		define?: (columns: TableBuilder) => void,
	) {
		if (define) define(this.definition);
	}

	/** Adds columns. Can be called more than once. */
	public columns(define: (columns: TableBuilder) => void): this {
		define(this.definition);
		return this;
	}

	/** Does nothing (instead of failing) when the table already exists. */
	public ifNotExists(enabled: boolean = true): this {
		this.onlyIfMissing = enabled;
		return this;
	}

	public shards(count: number): this {
		this.definition.shards(count);
		return this;
	}

	/**
	 * @description Adds a column for every key of a data template, typed from its value, with the value as the
	 * default. Pass the data itself, or the name of a template from `IMPORT` or `db.define`. Columns you add
	 * yourself win over the template's.
	 *
	 * ```ts
	 * db.schema.createTable("players").like(defaultPlayerData).columns((c) => c.bigint("userId").primaryKey());
	 * ```
	 */
	/** Only the server holding a row's session lock (`db.lock`) may write that row. */
	public sessionLock(enabled: boolean = true): this {
		this.locked = enabled;
		return this;
	}

	/** How the table's shards are saved: `"JSON"`, `"COMPACT"` or `"PACKED"`. Case doesn't matter. */
	public storage(format: StorageFormat | Lowercase<StorageFormat>): this {
		this.format = <StorageFormat>format.upper();
		return this;
	}

	public like(template: string | object): this {
		this.template = isString(template) ? { name: template } : { value: Object.deepCopy(template) };
		return this;
	}

	public toStatement(): CreateTableStatement {
		return {
			kind: "CREATE_TABLE",
			table: this.tableName,
			ifNotExists: this.onlyIfMissing,
			columns: [...this.definition.columns],
			primaryKey: this.definition.primaryKeyName,
			uniqueKeys: [...this.definition.uniqueKeys],
			shards: this.definition.shardCount,
			like: this.template,
			sessionLock: this.locked ? true : undefined,
			storage: this.format,
		};
	}

	public toSQL(): string {
		return compileStatement(this.toStatement());
	}

	public run(): Promise<QueryResult> {
		return this.runner.execute(this.toStatement());
	}
}

/** Builds an ALTER TABLE. Typed column methods add columns. */
export class AlterTableBuilder extends ColumnFactory {
	private readonly actions: AlterAction[] = [];

	constructor(
		private readonly runner: QueryRunner,
		public readonly tableName: string,
	) {
		super();
	}

	protected addColumn(definition: ColumnDefinition): ColumnBuilder {
		this.actions.push({ action: "ADD", column: definition });
		return new ColumnBuilder(definition);
	}

	/** Adds the template keys that aren't columns yet. Safe to run every server start, so new data keys get columns. */
	/** Changes how the table's shards are saved, and rewrites them in the new format. */
	public storage(format: StorageFormat | Lowercase<StorageFormat>): this {
		this.actions.push({ action: "STORAGE", format: <StorageFormat>format.upper() });
		return this;
	}

	/** Turns session locking on or off for the table. */
	public sessionLock(enabled: boolean = true): this {
		this.actions.push({ action: "SESSION_LOCK", enabled });
		return this;
	}

	public addColumnsLike(template: string | object): this {
		this.actions.push({
			action: "ADD_LIKE",
			template: isString(template) ? { name: template } : { value: Object.deepCopy(template) },
		});
		return this;
	}

	public dropColumn(name: string): this {
		this.actions.push({ action: "DROP", column: name });
		return this;
	}

	public renameColumn(from: string, to: string): this {
		this.actions.push({ action: "RENAME_COLUMN", from, to });
		return this;
	}

	/** Changes a column's type and options. Existing rows aren't converted; new writes follow the new type. */
	public modifyColumn(name: string, dataType: DataType | string, length?: number): ColumnBuilder {
		const definition: ColumnDefinition = {
			name,
			type: resolveDataType(dataType),
			length,
			primaryKey: false,
			autoIncrement: false,
			notNull: false,
			unique: false,
		};
		this.actions.push({ action: "MODIFY", column: definition });
		return new ColumnBuilder(definition);
	}

	public renameTo(name: string): this {
		this.actions.push({ action: "RENAME_TABLE", to: name });
		return this;
	}

	public toStatement(): AlterTableStatement {
		return { kind: "ALTER_TABLE", table: this.tableName, actions: [...this.actions] };
	}

	public toSQL(): string {
		return compileStatement(this.toStatement());
	}

	public run(): Promise<QueryResult> {
		return this.runner.execute(this.toStatement());
	}
}

/**
 * Creates and changes tables from code:
 *
 * ```ts
 * await db.schema
 * 	.createTable("players", (columns) => {
 * 		columns.int("userId").primaryKey();
 * 		columns.varchar("name", 20).notNull();
 * 		columns.int("coins").defaultTo(0);
 * 	})
 * 	.ifNotExists()
 * 	.run();
 * ```
 */
export class SchemaBuilder {
	constructor(private readonly runner: QueryRunner) {}

	public createTable(name: string, define?: (columns: TableBuilder) => void): CreateTableBuilder {
		return new CreateTableBuilder(this.runner, name, define);
	}

	/** Builds and runs an ALTER TABLE. With no `define`, returns the builder to chain and `run()` yourself. */
	public alterTable(name: string, define?: (table: AlterTableBuilder) => void): AlterTableBuilder {
		const builder = new AlterTableBuilder(this.runner, name);
		if (define) define(builder);
		return builder;
	}

	public dropTable(name: string, ifExists: boolean = true): Promise<QueryResult> {
		return this.runner.execute({ kind: "DROP_TABLE", table: name, ifExists });
	}

	public renameTable(from: string, to: string): Promise<QueryResult> {
		return this.runner.execute({ kind: "ALTER_TABLE", table: from, actions: [{ action: "RENAME_TABLE", to }] });
	}

	public truncate(name: string): Promise<QueryResult> {
		return this.runner.execute({ kind: "TRUNCATE", table: name });
	}
}
