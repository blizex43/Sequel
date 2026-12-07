import Object from "@rbxts/object-utils";
import type { Signal } from "../utility/signal";
import { hiddenRowId, type ErrorCode, type StatementKind } from "../enums";
import { compileCreateTable, compileExpression } from "../sql/compiler";
import type {
	AlterTableStatement,
	ColumnDefinition,
	CreateTableStatement,
	DeleteStatement,
	Expression,
	InsertStatement,
	QueryResult,
	ResolvedSequelOptions,
	Row,
	SelectColumn,
	SelectStatement,
	SqlParameters,
	Statement,
	TableSchema,
	TemplateReference,
	UpdateStatement,
} from "../types/sequel-types";
import type { Maybe } from "../types/utility";
import { decodeValue, encodeValue, fromJSON, roundHalfAwayFromZero } from "../utility/codec";
import { sequelError } from "../utility/errors";
import { isBuffer } from "../utility/bytes";
import { decodeKey, encodeKey, shardOf } from "../utility/keys";
import { all } from "../utility/promise";
import { textWidth } from "../utility/strings";
import { isBoolean, isNumber, isObject, isString } from "../utility/t-isA";
import { compareValues, displayValue, formatNumber, toNumber, valueEquals } from "../utility/values";
import { containsAggregate, evaluate, forEachColumn, likeMatch, matches } from "./evaluator";
import type { EncodedRow, Session, ShardRows, Storage } from "./storage";
import { LockManager } from "./locks";
import { inferColumns, loadTemplate } from "./template";

interface LoadedRow {
	key: string;
	shard: number;
	row: Row;
}

interface OutputRow {
	row: Row;
	/** The row ORDER BY and HAVING read from: the source row with the output's aliases on top. */
	source: Row;
	group?: Row[];
}

const ddlKinds = new Set<StatementKind>(["CREATE_TABLE", "DROP_TABLE", "TRUNCATE", "ALTER_TABLE"]);

function mergeRows(base: Row, overlay: Row): Row {
	const merged: Row = {};
	for (const [key, value] of pairs(base)) merged[key] = value;
	for (const [key, value] of pairs(overlay)) merged[key] = value;
	return merged;
}

/** The text a primary key value is stored under. `1` and `"1"` are the same key. */
export function primaryKeyText(value: unknown): string {
	return isNumber(value) ? formatNumber(value) : displayValue(value);
}

function emptyResult(kind: StatementKind): QueryResult {
	return { kind, rows: [], columns: [], affectedRows: 0, elapsed: 0, warnings: [] };
}

/**
 * Runs parsed statements against storage.
 */
export class Executor {
	/** Data templates by lowercase name, from `IMPORT` and `db.define`. */
	private readonly templates = new Map<string, object>();

	public readonly locks: LockManager;

	constructor(
		private readonly storage: Storage,
		private readonly options: ResolvedSequelOptions,
		private readonly changed: Signal<(tableName: string, kind: StatementKind) => void>,
	) {
		this.locks = new LockManager(storage.adapter, options);
	}

	// Session locks

	/** The storage key and display name of a row's lock, with the key converted to the primary key's type. */
	public async rowLock(tableName: string, key: unknown): Promise<[string, string, TableSchema]> {
		const schema = await this.requireSchema(tableName);
		const column = this.findColumn(schema, schema.primaryKey)!;
		// Forgiving: a Player locks by UserId.
		const value = typeIs(key, "Instance") && key.IsA("Player") ? key.UserId : key;
		const coerced = this.coerce(column, value, []);
		if (coerced === undefined) throw sequelError("ER_WRONG_ARGUMENTS", `LOCK needs a key for '${schema.name}'`);
		const keyText = primaryKeyText(coerced);
		return [this.storage.lockKey(schema.name, encodeKey(keyText)), `${schema.name}:${keyText}`, schema];
	}

	/** Takes a row's session lock. Throws ER_LOCK_WAIT_TIMEOUT when another server keeps it past `wait` seconds. */
	public async lockRow(tableName: string, key: unknown, wait?: number): Promise<boolean> {
		const [lockKey, name] = await this.rowLock(tableName, key);
		const status = await this.locks.acquire(lockKey, name, wait ?? this.options.lockWait);
		if (status === "timedOut") throw LockManager.timeoutError(name, await this.locks.owner(lockKey));
		return status === "acquired";
	}

	public async unlockRow(tableName: string, key: unknown): Promise<boolean> {
		const [lockKey] = await this.rowLock(tableName, key);
		return this.locks.release(lockKey);
	}

	/** Refuses the write unless this server holds the lock of every row it touches. Local only, so it costs nothing. */
	private requireLocks(schema: TableSchema, encodedKeys: ReadonlySet<string>): void {
		if (!schema.sessionLock) return;
		for (const encoded of encodedKeys) {
			if (this.locks.holds(this.storage.lockKey(schema.name, encoded))) continue;
			throw sequelError(
				"ER_LOCK_NOT_HELD",
				`Row '${decodeKey(encoded)}' of '${schema.name}' is session locked: run LOCK ${schema.name} KEY ${decodeKey(encoded)} first`,
			);
		}
	}

	/** Registers a data template for `CREATE TABLE ... LIKE name`. The data is copied, so later edits to it don't leak in. */
	public define(name: string, template: object): void {
		this.templates.set(name.lower(), Object.deepCopy(template));
	}

	public getTemplate(name: string): Maybe<object> {
		return this.templates.get(name.lower());
	}

	private resolveTemplate(reference: TemplateReference, parameters: Maybe<SqlParameters>): object {
		if (reference.value !== undefined) return reference.value;
		if (reference.parameter !== undefined)
			return loadTemplate(evaluate(reference.parameter, { parameters }), undefined, "The template parameter");
		const template = this.getTemplate(reference.name ?? "");
		if (template === undefined)
			throw sequelError(
				"ER_WRONG_ARGUMENTS",
				`There's no template named '${reference.name}'. IMPORT it first, or call db.define("${reference.name}", data).`,
			);
		return template;
	}

	/** The columns of a template, with any explicit columns overriding the template's by name. */
	private columnsFromTemplate(
		reference: TemplateReference,
		explicit: ColumnDefinition[],
		parameters: Maybe<SqlParameters>,
		warnings: string[],
	): ColumnDefinition[] {
		const inferred = inferColumns(this.resolveTemplate(reference, parameters));
		for (const reason of inferred.skipped) warnings.push(reason);
		const columns = [...explicit];
		for (const column of inferred.columns) {
			const lower = column.name.lower();
			const override = explicit.find((definition) => definition.name.lower() === lower);
			if (!override) {
				columns.push(column);
			} else if (override.defaultExpression === undefined && override.defaultValue === undefined) {
				// An overridden column keeps the template's value as its default, converted to the new type.
				const value = this.coerce(override, decodeValue(column.defaultValue), warnings);
				if (value !== undefined) override.defaultValue = encodeValue(value);
			}
		}
		return columns;
	}

	public async execute(
		statement: Statement,
		parameters: Maybe<SqlParameters>,
		session: Session,
	): Promise<QueryResult> {
		const started = os.clock();
		if (session.active && ddlKinds.has(statement.kind)) await this.commit(session);
		const result = await this.run(statement, parameters, session);
		result.elapsed = os.clock() - started;
		if (this.options.verbose) print(`[Sequel] ${statement.kind} (${string.format("%.3f", result.elapsed)}s)`);
		return result;
	}

	public async commit(session: Session): Promise<void> {
		if (!session.active) return;
		const tables = await this.storage.commit(session);
		for (const tableName of tables) this.changed.Fire(tableName, "COMMIT");
	}

	private async run(statement: Statement, parameters: Maybe<SqlParameters>, session: Session): Promise<QueryResult> {
		switch (statement.kind) {
			case "SELECT":
				return this.select(statement, parameters, session);
			case "INSERT":
				return this.notify(
					statement.table,
					"INSERT",
					session,
					await this.insert(statement, parameters, session),
				);
			case "UPDATE":
				return this.notify(
					statement.table,
					"UPDATE",
					session,
					await this.update(statement, parameters, session),
				);
			case "DELETE":
				return this.notify(
					statement.table,
					"DELETE",
					session,
					await this.remove(statement, parameters, session),
				);
			case "CREATE_TABLE":
				return this.notify(
					statement.table,
					"CREATE_TABLE",
					session,
					await this.createTable(statement, parameters),
				);
			case "DROP_TABLE":
				return this.notify(
					statement.table,
					"DROP_TABLE",
					session,
					await this.dropTable(statement.table, statement.ifExists),
				);
			case "TRUNCATE":
				return this.notify(statement.table, "TRUNCATE", session, await this.truncate(statement.table));
			case "ALTER_TABLE":
				return this.notify(
					statement.table,
					"ALTER_TABLE",
					session,
					await this.alterTable(statement, parameters),
				);
			case "SHOW_TABLES":
				return this.showTables(statement.like);
			case "DESCRIBE":
				return this.describe(statement.table);
			case "SHOW_CREATE_TABLE": {
				const schema = await this.requireSchema(statement.table);
				const result = emptyResult("SHOW_CREATE_TABLE");
				result.columns = ["Table", "Create Table"];
				result.rows = [{ Table: schema.name, "Create Table": compileCreateTable(schema) }];
				return result;
			}
			case "BEGIN":
				await this.commit(session);
				session.begin();
				return emptyResult("BEGIN");
			case "COMMIT":
				await this.commit(session);
				return emptyResult("COMMIT");
			case "ROLLBACK":
				session.clear();
				return emptyResult("ROLLBACK");
			case "LOCK": {
				const result = emptyResult("LOCK");
				const wait =
					statement.wait !== undefined ? toNumber(evaluate(statement.wait, { parameters })) : undefined;
				const acquired = await this.lockRow(statement.table, evaluate(statement.key, { parameters }), wait);
				result.affectedRows = acquired ? 1 : 0;
				if (!acquired) result.warnings.push("This server already holds the lock");
				return result;
			}
			case "UNLOCK": {
				const result = emptyResult("UNLOCK");
				if (statement.table === undefined || statement.key === undefined) {
					result.affectedRows = await this.locks.releaseAll();
					return result;
				}
				const released = await this.unlockRow(statement.table, evaluate(statement.key, { parameters }));
				result.affectedRows = released ? 1 : 0;
				if (!released) result.warnings.push("This server didn't hold the lock");
				return result;
			}
			case "IMPORT": {
				const source =
					statement.parameter !== undefined ? evaluate(statement.parameter, { parameters }) : statement.path;
				const label = statement.path !== undefined ? `'${statement.path}'` : "The imported value";
				this.define(statement.alias, loadTemplate(source, statement.exportName, label));
				return emptyResult("IMPORT");
			}
		}
	}

	private notify(tableName: string, kind: StatementKind, session: Session, result: QueryResult): QueryResult {
		if (!session.active && (result.affectedRows > 0 || ddlKinds.has(kind))) this.changed.Fire(tableName, kind);
		return result;
	}

	// Schema helpers

	private noSuchTable(tableName: string): string {
		return sequelError("ER_NO_SUCH_TABLE", `Table '${this.options.name}.${tableName}' doesn't exist`);
	}

	/** Finds a table's schema. Names match exactly first, then ignoring case. */
	public async findSchema(tableName: string): Promise<Maybe<TableSchema>> {
		const schema = await this.storage.getSchema(tableName);
		if (schema) return schema;
		const lower = tableName.lower();
		const catalog = await this.storage.getCatalog();
		const match = catalog.tables.find((name) => name.lower() === lower);
		return match !== undefined && match !== tableName ? this.storage.getSchema(match) : undefined;
	}

	public async requireSchema(tableName: string): Promise<TableSchema> {
		const schema = await this.findSchema(tableName);
		if (!schema) throw this.noSuchTable(tableName);
		return schema;
	}

	private findColumn(schema: TableSchema, name: string): Maybe<ColumnDefinition> {
		for (const column of schema.columns) if (column.name === name) return column;
		const lower = name.lower();
		for (const column of schema.columns) if (column.name.lower() === lower) return column;
		return undefined;
	}

	private requireColumn(schema: TableSchema, name: string, clause: string): ColumnDefinition {
		const column = this.findColumn(schema, name);
		if (!column || (column.hidden && name !== hiddenRowId))
			throw sequelError("ER_BAD_FIELD_ERROR", `Unknown column '${name}' in '${clause}'`);
		return column;
	}

	/**
	 * @description Checks every column an expression reads exists, and rewrites names to the schema's spelling so
	 * `WHERE Coins > 5` works on a `coins` column. Aliases from the SELECT list are allowed when given.
	 */
	private resolveColumns(
		expression: Maybe<Expression>,
		schema: TableSchema,
		clause: string,
		aliases?: Set<string>,
	): void {
		if (expression === undefined) return;
		if (expression.kind === "column") {
			if (aliases?.has(expression.name)) return;
			expression.name = this.requireColumn(schema, expression.name, clause).name;
			return;
		}
		forEachColumn(expression, (name) => {
			if (aliases?.has(name)) return;
			this.requireColumn(schema, name, clause);
		});
		this.renameColumns(expression, schema);
	}

	private renameColumns(expression: Expression, schema: TableSchema): void {
		switch (expression.kind) {
			case "column": {
				const column = this.findColumn(schema, expression.name);
				if (column) expression.name = column.name;
				break;
			}
			case "call":
				if (expression.name !== "VALUES")
					for (const argument of expression.args) this.renameColumns(argument, schema);
				break;
			case "binary":
				this.renameColumns(expression.left, schema);
				this.renameColumns(expression.right, schema);
				break;
			case "unary":
				this.renameColumns(expression.operand, schema);
				break;
			case "in":
				this.renameColumns(expression.target, schema);
				for (const item of expression.list) this.renameColumns(item, schema);
				break;
			case "between":
				this.renameColumns(expression.target, schema);
				this.renameColumns(expression.low, schema);
				this.renameColumns(expression.high, schema);
				break;
			case "null-check":
				this.renameColumns(expression.target, schema);
				break;
			case "like":
				this.renameColumns(expression.target, schema);
				this.renameColumns(expression.pattern, schema);
				break;
		}
	}

	// Row encoding

	private decodeRow(schema: TableSchema, encoded: EncodedRow): Row {
		const row: Row = {};
		for (const column of schema.columns) {
			const stored = encoded[column.name];
			const value = stored !== undefined ? stored : column.defaultValue;
			if (value !== undefined) row[column.name] = isObject(value) || isBuffer(value) ? decodeValue(value) : value;
		}
		return row;
	}

	private encodeRow(schema: TableSchema, row: Row): EncodedRow {
		const encoded: EncodedRow = {};
		const keepBuffers = this.storage.adapter.supportsBuffers === true;
		for (const column of schema.columns) {
			const value = row[column.name];
			if (value !== undefined) encoded[column.name] = encodeValue(value, keepBuffers);
		}
		return encoded;
	}

	/**
	 * @description Converts a value to fit a column. In strict mode a value that can't fit throws, as MySQL's strict
	 * mode does; otherwise it's converted and a warning is added.
	 */
	private coerce(column: ColumnDefinition, value: unknown, warnings: string[]): unknown {
		if (value === undefined) return undefined;
		const strict = this.options.strict;
		const fail = (message: string, fallback: unknown, code: ErrorCode = "ER_TRUNCATED_WRONG_VALUE") => {
			if (strict) throw sequelError(code, message);
			warnings.push(message);
			return fallback;
		};
		const kind = typeOf(value);

		switch (column.type) {
			case "INT": {
				const number = toNumber(value);
				if (number === undefined)
					return fail(`Incorrect integer value: '${displayValue(value)}' for column '${column.name}'`, 0);
				return number % 1 === 0 ? number : roundHalfAwayFromZero(number);
			}
			case "NUMBER": {
				const number = toNumber(value);
				return number !== undefined
					? number
					: fail(`Incorrect decimal value: '${displayValue(value)}' for column '${column.name}'`, 0);
			}
			case "VARCHAR":
			case "CHAR":
			case "TEXT": {
				const text = isString(value) ? value : displayValue(value);
				if (column.length !== undefined && textWidth(text) > column.length) {
					const cut = utf8.offset(text, column.length + 1);
					return fail(
						`Data too long for column '${column.name}'`,
						cut !== undefined ? text.sub(1, cut - 1) : text.sub(1, column.length),
						"ER_DATA_TOO_LONG",
					);
				}
				return text;
			}
			case "BOOLEAN": {
				if (isBoolean(value)) return value;
				if (isNumber(value)) return value !== 0;
				if (isString(value)) {
					const lower = value.lower();
					if (lower === "true" || lower === "1") return true;
					if (lower === "false" || lower === "0") return false;
				}
				return fail(`Incorrect boolean value: '${displayValue(value)}' for column '${column.name}'`, false);
			}
			case "JSON": {
				if (isString(value)) {
					const parsed = fromJSON(value);
					return parsed !== undefined
						? parsed
						: fail(`Invalid JSON text for column '${column.name}'`, undefined, "ER_INVALID_JSON_TEXT");
				}
				return value;
			}
			case "DATETIME": {
				if (kind === "DateTime") return (<DateTime>value).UnixTimestamp;
				const number = toNumber(value);
				return number !== undefined
					? number
					: fail(`Incorrect datetime value: '${displayValue(value)}' for column '${column.name}'`, 0);
			}
			case "VECTOR3": {
				if (kind === "Vector3") return value;
				const parts = this.components(value, ["X", "Y", "Z"]);
				return parts
					? new Vector3(parts[0], parts[1], parts[2])
					: fail(`Incorrect Vector3 value for column '${column.name}'`, undefined);
			}
			case "VECTOR2": {
				if (kind === "Vector2") return value;
				const parts = this.components(value, ["X", "Y"]);
				return parts
					? new Vector2(parts[0], parts[1])
					: fail(`Incorrect Vector2 value for column '${column.name}'`, undefined);
			}
			case "COLOR3": {
				if (kind === "Color3") return value;
				const parts = this.components(value, ["R", "G", "B"]);
				return parts
					? new Color3(parts[0], parts[1], parts[2])
					: fail(`Incorrect Color3 value for column '${column.name}'`, undefined);
			}
			case "BLOB": {
				let bytes: Maybe<buffer>;
				if (kind === "buffer") bytes = <buffer>value;
				else if (isString(value)) bytes = buffer.fromstring(value);
				else if (isNumber(value) || isBoolean(value)) bytes = buffer.fromstring(displayValue(value));
				if (bytes === undefined)
					return fail(
						`Incorrect binary value for column '${column.name}': expected a buffer or string`,
						undefined,
					);
				if (column.length !== undefined && buffer.len(bytes) > column.length) {
					const cut = buffer.create(column.length);
					buffer.copy(cut, 0, bytes, 0, column.length);
					return fail(`Data too long for column '${column.name}'`, cut, "ER_DATA_TOO_LONG");
				}
				return bytes;
			}
			case "CFRAME": {
				if (kind === "CFrame") return value;
				if (kind === "Vector3") return new CFrame(<Vector3>value);
				return fail(`Incorrect CFrame value for column '${column.name}'`, undefined);
			}
		}
		return value;
	}

	/** Reads `{ X = 1, Y = 2 }` or `{ 1, 2 }` into numbers, so plain Luau tables can fill vector columns. */
	private components(value: unknown, names: string[]): Maybe<number[]> {
		if (!isObject(value)) return undefined;
		const record = <Record<string | number, unknown>>value;
		const parts: number[] = [];
		for (let index = 0; index < names.size(); index++) {
			const part = toNumber(record[names[index]] ?? record[names[index].lower()] ?? record[index + 1]);
			if (part === undefined) return undefined;
			parts.push(part);
		}
		return parts;
	}

	/** Fills defaults, converts values to their column types and enforces NOT NULL. */
	private finalizeRow(schema: TableSchema, row: Row, warnings: string[], fillDefaults: boolean): Row {
		const finished: Row = {};
		for (const column of schema.columns) {
			let value = row[column.name];
			if (value === undefined && fillDefaults && column.defaultValue !== undefined)
				value = decodeValue(column.defaultValue);
			value = this.coerce(column, value, warnings);
			if (value === undefined && (column.notNull || column.primaryKey))
				throw sequelError("ER_BAD_NULL_ERROR", `Column '${column.name}' cannot be null`);
			if (value !== undefined) finished[column.name] = value;
		}
		return finished;
	}

	// Reading

	/**
	 * @description Finds primary key values a WHERE clause pins down (`id = 5`, `id IN (1, 2)`), so only the
	 * shards holding them are read.
	 */
	private primaryKeyLookup(
		expression: Maybe<Expression>,
		primaryKey: string,
		parameters: Maybe<SqlParameters>,
	): Maybe<unknown[]> {
		if (expression === undefined) return undefined;
		const isConstant = (node: Expression) => node.kind === "literal" || node.kind === "parameter";
		const isKey = (node: Expression) => node.kind === "column" && node.name === primaryKey;
		if (expression.kind === "binary") {
			if (expression.operator === "AND")
				return (
					this.primaryKeyLookup(expression.left, primaryKey, parameters) ??
					this.primaryKeyLookup(expression.right, primaryKey, parameters)
				);
			if (expression.operator === "=") {
				if (isKey(expression.left) && isConstant(expression.right))
					return [evaluate(expression.right, { parameters })];
				if (isKey(expression.right) && isConstant(expression.left))
					return [evaluate(expression.left, { parameters })];
			}
		} else if (
			expression.kind === "in" &&
			!expression.negated &&
			isKey(expression.target) &&
			expression.list.every(isConstant)
		) {
			return expression.list.map((item) => evaluate(item, { parameters }));
		}
		return undefined;
	}

	private async loadRows(
		schema: TableSchema,
		where: Maybe<Expression>,
		parameters: Maybe<SqlParameters>,
		session: Session,
	): Promise<LoadedRow[]> {
		const lookup = this.primaryKeyLookup(where, schema.primaryKey, parameters);
		let indices: number[];
		let keys: Maybe<Set<string>>;
		if (lookup) {
			keys = new Set();
			const shardSet = new Set<number>();
			indices = [];
			for (const value of lookup) {
				if (value === undefined) continue;
				const text = primaryKeyText(value);
				keys.add(encodeKey(text));
				const shard = shardOf(text, schema.shards);
				if (!shardSet.has(shard)) {
					shardSet.add(shard);
					indices.push(shard);
				}
			}
		} else {
			indices = [];
			for (let index = 0; index < schema.shards; index++) indices.push(index);
		}
		if (indices.size() === 0) return [];

		const shards = await this.storage.readShards(schema.name, indices, session);
		const loaded: LoadedRow[] = [];
		if (keys) {
			// Look the keys up directly instead of scanning the shard.
			for (const key of keys) {
				const shard = shardOf(decodeKey(key), schema.shards);
				const encoded = shards[indices.indexOf(shard)]?.[key];
				if (encoded !== undefined) loaded.push({ key, shard, row: this.decodeRow(schema, encoded) });
			}
			return loaded;
		}
		for (let position = 0; position < shards.size(); position++) {
			const shard = indices[position];
			for (const [key, encoded] of pairs(shards[position]))
				loaded.push({ key, shard, row: this.decodeRow(schema, encoded) });
		}
		return loaded;
	}

	private columnName(column: SelectColumn): string {
		if (column.alias !== undefined) return column.alias;
		return column.expression.kind === "column" ? column.expression.name : compileExpression(column.expression);
	}

	private evaluateCount(
		expression: Maybe<Expression>,
		parameters: Maybe<SqlParameters>,
		clause: string,
	): Maybe<number> {
		if (expression === undefined) return undefined;
		const value = toNumber(evaluate(expression, { parameters }));
		if (value === undefined || value < 0)
			throw sequelError("ER_WRONG_ARGUMENTS", `Incorrect arguments to ${clause}`);
		return math.floor(value);
	}

	private sortRows<T extends defined>(items: T[], keysOf: (item: T) => unknown[], directions: string[]): T[] {
		const decorated = items.map((item, index) => ({ item, index, keys: keysOf(item) }));
		decorated.sort((a, b) => {
			for (let index = 0; index < directions.size(); index++) {
				const comparison = compareValues(a.keys[index], b.keys[index]);
				if (comparison !== 0) return directions[index] === "DESC" ? comparison > 0 : comparison < 0;
			}
			return a.index < b.index;
		});
		return decorated.map((entry) => entry.item);
	}

	// Statements

	private async select(
		statement: SelectStatement,
		parameters: Maybe<SqlParameters>,
		session: Session,
	): Promise<QueryResult> {
		const result = emptyResult("SELECT");
		if (statement.table === undefined) {
			const row: Row = {};
			for (const column of statement.columns) {
				const name = this.columnName(column);
				result.columns.push(name);
				row[name] = evaluate(column.expression, { parameters });
			}
			result.rows = [row];
			return result;
		}

		const schema = await this.requireSchema(statement.table);
		const aliases = new Set<string>();
		for (const column of statement.columns) {
			if (column.alias !== undefined) aliases.add(column.alias);
			if (column.expression.kind !== "star") this.resolveColumns(column.expression, schema, "field list");
		}
		this.resolveColumns(statement.where, schema, "where clause");
		for (const expression of statement.groupBy) this.resolveColumns(expression, schema, "group statement", aliases);
		this.resolveColumns(statement.having, schema, "having clause", aliases);
		for (const term of statement.orderBy) this.resolveColumns(term.expression, schema, "order clause", aliases);

		const visible = schema.columns.filter((column) => !column.hidden);
		const names: string[] = [];
		for (const column of statement.columns) {
			if (column.expression.kind === "star") for (const definition of visible) names.push(definition.name);
			else names.push(this.columnName(column));
		}
		result.columns = names;

		const loaded = await this.loadRows(schema, statement.where, parameters, session);
		const sourceRows: Row[] = [];
		for (const entry of loaded)
			if (matches(statement.where, { row: entry.row, parameters })) sourceRows.push(entry.row);

		const project = (source: Row, group?: Row[]): Row => {
			const out: Row = {};
			for (const column of statement.columns) {
				if (column.expression.kind === "star") {
					for (const definition of visible) out[definition.name] = source[definition.name];
				} else {
					out[this.columnName(column)] = evaluate(column.expression, { row: source, group, parameters });
				}
			}
			return out;
		};

		const needsSource = statement.orderBy.size() > 0 || statement.having !== undefined;
		let outputs: OutputRow[] = [];
		const aggregated =
			statement.groupBy.size() > 0 ||
			statement.having !== undefined ||
			statement.columns.some((column) => containsAggregate(column.expression));

		if (aggregated) {
			const groups = new Map<string, Row[]>();
			const order: string[] = [];
			if (statement.groupBy.size() === 0) {
				groups.set("", sourceRows);
				order.push("");
			} else {
				for (const row of sourceRows) {
					const parts = statement.groupBy.map((expression) =>
						displayValue(evaluate(expression, { row, parameters })),
					);
					const key = parts.join("\0");
					const group = groups.get(key);
					if (group) group.push(row);
					else {
						groups.set(key, [row]);
						order.push(key);
					}
				}
			}
			for (const key of order) {
				const group = groups.get(key)!;
				const first = group[0] ?? {};
				const out = project(first, group);
				const source = needsSource ? mergeRows(first, out) : out;
				if (statement.having && !matches(statement.having, { row: source, group, parameters })) continue;
				outputs.push({ row: out, source, group });
			}
		} else {
			for (const row of sourceRows) {
				const out = project(row);
				outputs.push({ row: out, source: needsSource && aliases.size() > 0 ? mergeRows(row, out) : row });
			}
		}

		if (statement.distinct) {
			const seen = new Set<string>();
			outputs = outputs.filter((output) => {
				const key = names.map((name) => displayValue(output.row[name], "\0NULL")).join("\0");
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			});
		}

		if (statement.orderBy.size() > 0) {
			const directions = statement.orderBy.map((term) => term.direction);
			outputs = this.sortRows(
				outputs,
				(output) =>
					statement.orderBy.map((term) => {
						const expression = term.expression;
						// ORDER BY 2 sorts by the second selected column, as in MySQL.
						if (expression.kind === "literal" && isNumber(expression.value))
							return output.row[names[expression.value - 1]];
						return evaluate(expression, { row: output.source, group: output.group, parameters });
					}),
				directions,
			);
		}

		const offset = this.evaluateCount(statement.offset, parameters, "OFFSET") ?? 0;
		const limit = this.evaluateCount(statement.limit, parameters, "LIMIT");
		const finish = limit !== undefined ? math.min(outputs.size(), offset + limit) : outputs.size();
		for (let index = offset; index < finish; index++) result.rows.push(outputs[index].row);
		return result;
	}

	private async insert(
		statement: InsertStatement,
		parameters: Maybe<SqlParameters>,
		session: Session,
	): Promise<QueryResult> {
		const schema = await this.requireSchema(statement.table);
		const result = emptyResult("INSERT");
		const columns = (
			statement.columns ?? schema.columns.filter((column) => !column.hidden).map((column) => column.name)
		).map((name) => this.requireColumn(schema, name, "field list").name);
		const assignments = statement.onDuplicate?.map((assignment) => {
			const column = this.requireColumn(schema, assignment.column, "field list");
			this.resolveColumns(assignment.value, schema, "field list");
			return { column, value: assignment.value };
		});

		const rows: Row[] = [];
		for (let index = 0; index < statement.rows.size(); index++) {
			const values = statement.rows[index];
			if (values.size() !== columns.size())
				throw sequelError(
					"ER_WRONG_VALUE_COUNT_ON_ROW",
					`Column count doesn't match value count at row ${index + 1}`,
				);
			const row: Row = {};
			for (let position = 0; position < columns.size(); position++)
				row[columns[position]] = evaluate(values[position], { parameters });
			rows.push(row);
		}

		// AUTO_INCREMENT: reserve every id this statement needs in one atomic write.
		const autoColumn = schema.columns.find((column) => column.autoIncrement);
		if (autoColumn) {
			let needed = 0;
			let highestExplicit = 0;
			for (const row of rows) {
				const value = toNumber(row[autoColumn.name]);
				if (value === undefined || value === 0) needed++;
				else highestExplicit = math.max(highestExplicit, value);
			}
			if (needed > 0 || highestExplicit >= (schema.autoIncrement ?? 1)) {
				let nextId = await this.storage.reserveIds(schema.name, needed, highestExplicit);
				for (const row of rows) {
					const value = toNumber(row[autoColumn.name]);
					if (value === undefined || value === 0) {
						row[autoColumn.name] = nextId;
						if (result.insertId === undefined) result.insertId = nextId;
						nextId++;
					}
				}
			}
		}

		const finished = rows.map((row) => this.finalizeRow(schema, row, result.warnings, true));

		// UNIQUE columns other than the primary key need a scan; the primary key is checked inside each shard write.
		const uniqueColumns = schema.columns.filter((column) => column.unique && !column.primaryKey);
		let skipped: Maybe<Set<Row>>;
		if (uniqueColumns.size() > 0) {
			const existing = await this.loadRows(schema, undefined, parameters, session);
			for (const column of uniqueColumns) {
				const seen = new Map<string, string>();
				for (const entry of existing) {
					const value = entry.row[column.name];
					if (value !== undefined) seen.set(displayValue(value), entry.key);
				}
				for (const row of finished) {
					const value = row[column.name];
					if (value === undefined) continue;
					const text = displayValue(value);
					const owner = seen.get(text);
					const key = encodeKey(primaryKeyText(row[schema.primaryKey]));
					if (owner !== undefined && owner !== key) {
						if (!statement.ignore)
							throw sequelError("ER_DUP_ENTRY", `Duplicate entry '${text}' for key '${column.name}'`);
						skipped ??= new Set();
						skipped.add(row);
					}
					seen.set(text, key);
				}
			}
		}

		if (schema.sessionLock)
			this.requireLocks(
				schema,
				new Set(finished.map((row) => encodeKey(primaryKeyText(row[schema.primaryKey])))),
			);

		const groups = new Map<number, Row[]>();
		for (const row of finished) {
			if (skipped?.has(row)) continue;
			const shard = shardOf(primaryKeyText(row[schema.primaryKey]), schema.shards);
			const group = groups.get(shard);
			if (group) group.push(row);
			else groups.set(shard, [row]);
		}

		const writes: Promise<number>[] = [];
		for (const [shard, group] of groups) {
			writes.push(
				this.storage.mutateShard(
					schema.name,
					shard,
					(stored: ShardRows) => {
						let affected = 0;
						for (const row of group) {
							const keyText = primaryKeyText(row[schema.primaryKey]);
							const key = encodeKey(keyText);
							const current = stored[key];
							if (current === undefined) {
								stored[key] = this.encodeRow(schema, row);
								affected++;
							} else if (assignments) {
								const before = this.decodeRow(schema, current);
								const after = mergeRows(before, {});
								for (const assignment of assignments)
									after[assignment.column.name] = evaluate(assignment.value, {
										row: after,
										values: row,
										parameters,
									});
								const updated = this.finalizeRow(schema, after, [], false);
								if (!this.rowsEqual(schema, before, updated)) {
									stored[key] = this.encodeRow(schema, updated);
									affected += 2;
								}
							} else if (!statement.ignore) {
								throw sequelError("ER_DUP_ENTRY", `Duplicate entry '${keyText}' for key 'PRIMARY'`);
							}
						}
						return affected;
					},
					session,
				),
			);
		}
		for (const affected of await all(writes)) result.affectedRows += affected;
		return result;
	}

	private rowsEqual(schema: TableSchema, a: Row, b: Row): boolean {
		for (const column of schema.columns)
			if (!valueEquals(a[column.name], b[column.name]) && a[column.name] !== b[column.name]) return false;
		return true;
	}

	/** Collects the rows an UPDATE or DELETE targets, honoring ORDER BY and LIMIT, grouped by shard. */
	private async collectTargets(
		schema: TableSchema,
		statement: UpdateStatement | DeleteStatement,
		parameters: Maybe<SqlParameters>,
		session: Session,
	): Promise<[Map<number, Set<string>>, number]> {
		const loaded = await this.loadRows(schema, statement.where, parameters, session);
		let matched = loaded.filter((entry) => matches(statement.where, { row: entry.row, parameters }));
		if (statement.orderBy.size() > 0) {
			matched = this.sortRows(
				matched,
				(entry) => statement.orderBy.map((term) => evaluate(term.expression, { row: entry.row, parameters })),
				statement.orderBy.map((term) => term.direction),
			);
		}
		const limit = this.evaluateCount(statement.limit, parameters, "LIMIT");
		const count = limit !== undefined ? math.min(limit, matched.size()) : matched.size();
		const targets = new Map<number, Set<string>>();
		for (let index = 0; index < count; index++) {
			const entry = matched[index];
			const keys = targets.get(entry.shard);
			if (keys) keys.add(entry.key);
			else targets.set(entry.shard, new Set([entry.key]));
		}
		return [targets, count];
	}

	private async update(
		statement: UpdateStatement,
		parameters: Maybe<SqlParameters>,
		session: Session,
	): Promise<QueryResult> {
		const schema = await this.requireSchema(statement.table);
		const result = emptyResult("UPDATE");
		const assignments = statement.assignments.map((assignment) => {
			const column = this.requireColumn(schema, assignment.column, "field list");
			if (column.name === schema.primaryKey)
				throw sequelError(
					"ER_NOT_SUPPORTED_YET",
					`Changing the primary key '${column.name}' isn't supported. DELETE the row and INSERT it again instead.`,
				);
			this.resolveColumns(assignment.value, schema, "field list");
			return { column, value: assignment.value };
		});
		this.resolveColumns(statement.where, schema, "where clause");
		for (const term of statement.orderBy) this.resolveColumns(term.expression, schema, "order clause");

		const [targets, matched] = await this.collectTargets(schema, statement, parameters, session);
		result.matchedRows = matched;
		if (schema.sessionLock) for (const [, keys] of targets) this.requireLocks(schema, keys);
		const writes: Promise<number>[] = [];
		for (const [shard, keys] of targets) {
			writes.push(
				this.storage.mutateShard(
					schema.name,
					shard,
					(stored: ShardRows) => {
						let changed = 0;
						for (const key of keys) {
							const current = stored[key];
							if (current === undefined) continue;
							const before = this.decodeRow(schema, current);
							// Re-check against the latest row: another server may have changed it since it was read.
							if (!matches(statement.where, { row: before, parameters })) continue;
							const after = mergeRows(before, {});
							for (const assignment of assignments)
								after[assignment.column.name] = evaluate(assignment.value, { row: after, parameters });
							const updated = this.finalizeRow(schema, after, result.warnings, false);
							if (this.rowsEqual(schema, before, updated)) continue;
							stored[key] = this.encodeRow(schema, updated);
							changed++;
						}
						return changed;
					},
					session,
				),
			);
		}
		for (const changed of await all(writes)) result.affectedRows += changed;
		return result;
	}

	private async remove(
		statement: DeleteStatement,
		parameters: Maybe<SqlParameters>,
		session: Session,
	): Promise<QueryResult> {
		const schema = await this.requireSchema(statement.table);
		const result = emptyResult("DELETE");
		this.resolveColumns(statement.where, schema, "where clause");
		for (const term of statement.orderBy) this.resolveColumns(term.expression, schema, "order clause");

		const [targets] = await this.collectTargets(schema, statement, parameters, session);
		if (schema.sessionLock) for (const [, keys] of targets) this.requireLocks(schema, keys);
		const writes: Promise<number>[] = [];
		for (const [shard, keys] of targets) {
			writes.push(
				this.storage.mutateShard(
					schema.name,
					shard,
					(stored: ShardRows) => {
						let deleted = 0;
						for (const key of keys) {
							const current = stored[key];
							if (current === undefined) continue;
							if (!matches(statement.where, { row: this.decodeRow(schema, current), parameters }))
								continue;
							delete stored[key];
							deleted++;
						}
						return deleted;
					},
					session,
				),
			);
		}
		for (const deleted of await all(writes)) result.affectedRows += deleted;
		return result;
	}

	/** Evaluates a DEFAULT clause and stores it encoded. */
	private resolveDefault(column: ColumnDefinition, parameters: Maybe<SqlParameters>): void {
		if (column.defaultExpression === undefined) return;
		const value = this.coerce(column, evaluate(column.defaultExpression, { parameters }), []);
		column.defaultExpression = undefined;
		column.defaultValue = value !== undefined ? encodeValue(value) : undefined;
	}

	private implicitDefault(column: ColumnDefinition): unknown {
		switch (column.type) {
			case "INT":
			case "NUMBER":
			case "DATETIME":
				return 0;
			case "BOOLEAN":
				return false;
			case "VARCHAR":
			case "CHAR":
			case "TEXT":
				return "";
		}
		return undefined;
	}

	private async createTable(statement: CreateTableStatement, parameters: Maybe<SqlParameters>): Promise<QueryResult> {
		const result = emptyResult("CREATE_TABLE");
		if (await this.findSchema(statement.table)) {
			if (statement.ifNotExists) {
				result.warnings.push(`Table '${statement.table}' already exists`);
				return result;
			}
			throw sequelError("ER_TABLE_EXISTS_ERROR", `Table '${statement.table}' already exists`);
		}

		let columns = statement.columns.map((column) => Object.deepCopy(column));
		if (statement.like) columns = this.columnsFromTemplate(statement.like, columns, parameters, result.warnings);
		const names = new Set<string>();
		for (const column of columns) {
			const lower = column.name.lower();
			if (names.has(lower)) throw sequelError("ER_DUP_FIELDNAME", `Duplicate column name '${column.name}'`);
			names.add(lower);
			if (statement.uniqueKeys.some((key) => key.lower() === lower)) column.unique = true;
			this.resolveDefault(column, parameters);
		}

		if (statement.primaryKey !== undefined) {
			const column = columns.find((definition) => definition.name.lower() === statement.primaryKey!.lower());
			if (!column)
				throw sequelError("ER_BAD_FIELD_ERROR", `Key column '${statement.primaryKey}' doesn't exist in table`);
			column.primaryKey = true;
		}
		const keys = columns.filter((column) => column.primaryKey);
		if (keys.size() > 1) throw sequelError("ER_MULTIPLE_PRI_KEY", "Multiple primary key defined");
		const autoColumns = columns.filter((column) => column.autoIncrement);
		if (autoColumns.size() > 1 || (autoColumns[0] && !autoColumns[0].primaryKey && !autoColumns[0].unique))
			throw sequelError(
				"ER_WRONG_AUTO_KEY",
				"Incorrect table definition; there can be only one auto column and it must be defined as a key",
			);

		let primaryKey = keys[0];
		if (!primaryKey) {
			primaryKey = {
				name: hiddenRowId,
				type: "INT",
				primaryKey: true,
				autoIncrement: autoColumns.size() === 0,
				notNull: true,
				unique: false,
				hidden: true,
			};
			columns.push(primaryKey);
		}
		primaryKey.notNull = true;

		const now = os.time();
		await this.storage.setSchema({
			name: statement.table,
			columns,
			primaryKey: primaryKey.name,
			autoIncrement: 1,
			shards: math.clamp(math.floor(statement.shards ?? this.options.shards), 1, this.options.maxShards),
			sessionLock: statement.sessionLock === true ? true : undefined,
			storage: statement.storage ?? this.options.storage,
			createdAt: now,
			updatedAt: now,
			version: 1,
		});
		await this.storage.updateCatalog((catalog) => {
			if (!catalog.tables.includes(statement.table)) catalog.tables.push(statement.table);
		});
		return result;
	}

	private async dropTable(tableName: string, ifExists: boolean): Promise<QueryResult> {
		const result = emptyResult("DROP_TABLE");
		const schema = await this.findSchema(tableName);
		if (!schema) {
			if (ifExists) {
				result.warnings.push(`Unknown table '${this.options.name}.${tableName}'`);
				return result;
			}
			throw sequelError("ER_BAD_TABLE_ERROR", `Unknown table '${this.options.name}.${tableName}'`);
		}
		await this.storage.clearShards(schema.name, schema.shards);
		await this.storage.removeSchema(schema.name);
		await this.storage.updateCatalog((catalog) => {
			catalog.tables = catalog.tables.filter((name) => name !== schema.name);
		});
		return result;
	}

	private async truncate(tableName: string): Promise<QueryResult> {
		const schema = await this.requireSchema(tableName);
		await this.storage.clearShards(schema.name, schema.shards);
		await this.storage.updateSchema(schema.name, (latest) => {
			latest.autoIncrement = 1;
		});
		return emptyResult("TRUNCATE");
	}

	private async rewriteShards(schema: TableSchema, mutator: (stored: ShardRows) => number): Promise<void> {
		const writes: Promise<number>[] = [];
		for (let index = 0; index < schema.shards; index++)
			writes.push(this.storage.mutateShard(schema.name, index, mutator));
		await Promise.all(writes);
	}

	private async alterTable(statement: AlterTableStatement, parameters: Maybe<SqlParameters>): Promise<QueryResult> {
		const result = emptyResult("ALTER_TABLE");
		let schema = await this.requireSchema(statement.table);

		for (const action of statement.actions) {
			switch (action.action) {
				case "ADD": {
					const column = Object.deepCopy(action.column);
					if (this.findColumn(schema, column.name))
						throw sequelError("ER_DUP_FIELDNAME", `Duplicate column name '${column.name}'`);
					if (column.primaryKey || column.autoIncrement)
						throw sequelError(
							"ER_NOT_SUPPORTED_YET",
							"Adding a primary key or AUTO_INCREMENT column to an existing table isn't supported",
						);
					this.resolveDefault(column, parameters);
					// Existing rows read the default, so nothing is rewritten. NOT NULL columns get the type's zero value.
					if (column.defaultValue === undefined && column.notNull)
						column.defaultValue = encodeValue(this.implicitDefault(column));
					schema = await this.storage.updateSchema(schema.name, (latest) => {
						latest.columns.push(column);
					});
					break;
				}
				case "DROP": {
					const column = this.requireColumn(schema, action.column, "field list");
					if (column.name === schema.primaryKey)
						throw sequelError(
							"ER_CANT_DROP_FIELD_OR_KEY",
							`Can't DROP '${column.name}'; it's the primary key`,
						);
					// Rows keep the old value until they're nextId written, but it's never read again.
					schema = await this.storage.updateSchema(schema.name, (latest) => {
						latest.columns = latest.columns.filter((definition) => definition.name !== column.name);
					});
					break;
				}
				case "MODIFY": {
					const existing = this.requireColumn(schema, action.column.name, "field list");
					const column = Object.deepCopy(action.column);
					column.name = existing.name;
					column.primaryKey = existing.primaryKey || column.primaryKey;
					if (column.primaryKey && existing.name !== schema.primaryKey)
						throw sequelError("ER_MULTIPLE_PRI_KEY", "Multiple primary key defined");
					if (column.primaryKey) column.notNull = true;
					this.resolveDefault(column, parameters);
					schema = await this.storage.updateSchema(schema.name, (latest) => {
						latest.columns = latest.columns.map((definition) =>
							definition.name === column.name ? column : definition,
						);
					});
					break;
				}
				case "RENAME_COLUMN": {
					const column = this.requireColumn(schema, action.from, "field list");
					if (this.findColumn(schema, action.to) && action.to.lower() !== column.name.lower())
						throw sequelError("ER_DUP_FIELDNAME", `Duplicate column name '${action.to}'`);
					const from = column.name;
					const to = action.to;
					await this.rewriteShards(schema, (stored) => {
						for (const [, row] of pairs(stored)) {
							if (row[from] !== undefined) {
								row[to] = row[from];
								delete row[from];
							}
						}
						return 0;
					});
					schema = await this.storage.updateSchema(schema.name, (latest) => {
						for (const definition of latest.columns) if (definition.name === from) definition.name = to;
						if (latest.primaryKey === from) latest.primaryKey = to;
					});
					break;
				}
				case "STORAGE": {
					// Saves the new format, then rewrites every shard in it so the table changes over at once.
					const format = action.format;
					schema = await this.storage.updateSchema(schema.name, (latest) => {
						latest.storage = format;
					});
					await this.rewriteShards(schema, () => 0);
					break;
				}
				case "SESSION_LOCK": {
					const enabled = action.enabled;
					schema = await this.storage.updateSchema(schema.name, (latest) => {
						latest.sessionLock = enabled ? true : undefined;
					});
					break;
				}
				case "ADD_LIKE": {
					// Adds the template keys that aren't columns yet. Safe to run on every server start.
					const inferred = inferColumns(this.resolveTemplate(action.template, parameters));
					for (const reason of inferred.skipped) result.warnings.push(reason);
					const missing = inferred.columns.filter((column) => !this.findColumn(schema, column.name));
					if (missing.size() === 0) break;
					schema = await this.storage.updateSchema(schema.name, (latest) => {
						for (const column of missing)
							if (!latest.columns.some((definition) => definition.name.lower() === column.name.lower()))
								latest.columns.push(column);
					});
					result.affectedRows += missing.size();
					break;
				}
				case "RENAME_TABLE": {
					if (await this.findSchema(action.to))
						throw sequelError("ER_TABLE_EXISTS_ERROR", `Table '${action.to}' already exists`);
					const oldName = schema.name;
					const shards: number[] = [];
					for (let index = 0; index < schema.shards; index++) shards.push(index);
					const rows = await this.storage.readShards(oldName, shards);
					const renamed = Object.deepCopy(schema);
					renamed.name = action.to;
					renamed.updatedAt = os.time();
					await this.storage.setSchema(renamed);
					await Promise.all(rows.map((stored, index) => this.storage.writeShard(action.to, index, stored)));
					await this.storage.updateCatalog((catalog) => {
						catalog.tables = catalog.tables.filter((name) => name !== oldName);
						if (!catalog.tables.includes(action.to)) catalog.tables.push(action.to);
					});
					await this.storage.clearShards(oldName, schema.shards);
					await this.storage.removeSchema(oldName);
					schema = renamed;
					break;
				}
			}
		}
		return result;
	}

	private async showTables(like: Maybe<string>): Promise<QueryResult> {
		const catalog = await this.storage.getCatalog();
		const column = `Tables_in_${this.options.name}`;
		const result = emptyResult("SHOW_TABLES");
		result.columns = [column];
		const names = catalog.tables.filter((name) => like === undefined || likeMatch(name, like));
		names.sort((a, b) => a.lower() < b.lower());
		result.rows = names.map((name) => ({ [column]: name }));
		return result;
	}

	private async describe(tableName: string): Promise<QueryResult> {
		const schema = await this.requireSchema(tableName);
		const result = emptyResult("DESCRIBE");
		result.columns = ["Field", "Type", "Null", "Key", "Default", "Extra"];
		for (const column of schema.columns) {
			if (column.hidden) continue;
			const row: Row = {
				Field: column.name,
				Type: column.length !== undefined ? `${column.type}(${column.length})` : column.type,
				Null: column.notNull || column.primaryKey ? "NO" : "YES",
				Key: column.primaryKey ? "PRI" : column.unique ? "UNI" : "",
				Extra: column.autoIncrement ? "auto_increment" : "",
			};
			if (column.defaultValue !== undefined) row.Default = displayValue(decodeValue(column.defaultValue));
			result.rows.push(row);
		}
		return result;
	}

	/** Every row of a table, decoded. Used by `dump` and `dumpSQL`. */
	public async readTable(schema: TableSchema, session: Session): Promise<Row[]> {
		return (await this.loadRows(schema, undefined, undefined, session)).map((entry) => entry.row);
	}
}
