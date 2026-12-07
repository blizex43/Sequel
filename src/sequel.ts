import { Signal } from "./utility/signal";
import { HttpService, RunService } from "@rbxts/services";
import { encodeValue } from "./utility/codec";
import { t } from "@rbxts/t";
import type { StorageAdapter } from "./adapters/adapter";
import { DataStoreAdapter } from "./adapters/datastore";
import { normalizeParameters, raw, type QueryRunner } from "./builders/expressions";
import { TableQuery } from "./builders/query-builder";
import { SchemaBuilder } from "./builders/schema-builder";
import { Executor } from "./engine/executor";
import { inferColumns, loadTemplate } from "./engine/template";
import { Session, Storage } from "./engine/storage";
import { defaultSequelOptions, type FormatStyle, type StatementKind, type StorageFormat } from "./enums";
import { TableFormatter } from "./format/table-formatter";
import { compileCreateTable, compileStatement, compileValue, quoteIdentifier } from "./sql/compiler";
import { Parser } from "./sql/parser";
import type {
	ColumnDefinition,
	FormatOptions,
	QueryResult,
	ResolvedSequelOptions,
	Row,
	SequelOptions,
	SqlParameters,
	SqlQuery,
	SqlSource,
	Statement,
	TableSchema,
} from "./types/sequel-types";
import type { Awaitable, Maybe } from "./types/utility";
import { isSequelError, isSequelErrorCode, sequelError } from "./utility/errors";
import { isModuleScript, isObject, isString } from "./utility/t-isA";

const isAdapter = t.interface({ get: t.callback, set: t.callback, update: t.callback, remove: t.callback });
const isOptions = t.interface({
	adapter: isAdapter,
	name: t.optional(t.string),
	shards: t.optional(t.numberMin(1)),
	maxShards: t.optional(t.numberMin(1)),
	cacheLifetime: t.optional(t.numberMin(0)),
	schemaCacheLifetime: t.optional(t.numberMin(0)),
	strict: t.optional(t.boolean),
	verbose: t.optional(t.boolean),
	parseCacheSize: t.optional(t.numberMin(0)),
	lockLifetime: t.optional(t.numberMin(1)),
	lockHeartbeat: t.optional(t.numberMin(0.05)),
	lockWait: t.optional(t.number),
	lockRetryInterval: t.optional(t.numberMin(0)),
	releaseLocksOnClose: t.optional(t.boolean),
	storage: t.optional(t.union(t.literal("JSON"), t.literal("COMPACT"), t.literal("PACKED"))),
});

/**
 * @description The `sql` template tag: values become parameters, so they're never spliced into the SQL text.
 * ```ts
 * db.query(sql`SELECT * FROM players WHERE userId = ${player.UserId}`);
 * ```
 */
export function sql(strings: TemplateStringsArray, ...values: unknown[]): SqlQuery {
	return { text: strings.join("?"), parameters: values };
}

function isSqlQuery(value: unknown): value is SqlQuery {
	return isObject(value) && isString((<SqlQuery>value).text);
}

/** Reads SQL from text, a `sql` query or a ModuleScript (such as a compiled `.sql.ts` file). */
function loadSource(source: SqlSource): [string, Maybe<unknown[]>] {
	let loaded: unknown = source;
	if (isModuleScript(loaded)) loaded = require(loaded);
	if (isString(loaded)) return [loaded, undefined];
	if (isSqlQuery(loaded)) return [loaded.text, loaded.parameters];
	if (isObject(loaded) && isString((<{ default?: unknown }>loaded).default))
		return [<string>(<{ default: string }>loaded).default, undefined];
	throw sequelError("ER_WRONG_ARGUMENTS", "Expected SQL text, a sql`...` query, or a ModuleScript that returns one.");
}

function resolveOptions(input: SequelOptions | StorageAdapter | string): ResolvedSequelOptions {
	let options: SequelOptions;
	if (isString(input)) options = { adapter: new DataStoreAdapter(input) };
	else if (isAdapter(input) && !("adapter" in input)) options = { adapter: <StorageAdapter>input };
	else options = <SequelOptions>input;

	if (!isOptions(options)) {
		const reason = isAdapter((<Partial<SequelOptions>>options)?.adapter)
			? "an option has the wrong type"
			: "'adapter' needs get, set, update and remove methods";
		throw sequelError("ER_INVALID_OPTIONS", `Invalid Sequel options: ${reason}`);
	}
	const name = options.name !== undefined && options.name !== "" ? options.name : defaultSequelOptions.name;
	return {
		adapter: options.adapter,
		name,
		shards: math.floor(options.shards ?? defaultSequelOptions.shards),
		maxShards: math.floor(options.maxShards ?? defaultSequelOptions.maxShards),
		cacheLifetime: options.cacheLifetime ?? defaultSequelOptions.cacheLifetime,
		schemaCacheLifetime: options.schemaCacheLifetime ?? defaultSequelOptions.schemaCacheLifetime,
		strict: options.strict ?? defaultSequelOptions.strict,
		verbose: options.verbose ?? defaultSequelOptions.verbose,
		parseCacheSize: options.parseCacheSize ?? defaultSequelOptions.parseCacheSize,
		lockLifetime: options.lockLifetime ?? defaultSequelOptions.lockLifetime,
		lockHeartbeat: options.lockHeartbeat ?? defaultSequelOptions.lockHeartbeat,
		lockWait: options.lockWait ?? defaultSequelOptions.lockWait,
		lockRetryInterval: options.lockRetryInterval ?? defaultSequelOptions.lockRetryInterval,
		releaseLocksOnClose: options.releaseLocksOnClose ?? defaultSequelOptions.releaseLocksOnClose,
		storage: options.storage ?? defaultSequelOptions.storage,
	};
}

/** Bytes a table takes in each storage format. `packed` is raw bytes; adapters without buffers save it as base64. */
export interface StorageSize {
	format: StorageFormat;
	json: number;
	compact: number;
	packed: number;
}

/**
 * Runs SQL text and builders on a session. Shared by `Sequel` and `SequelTransaction`.
 */
abstract class Connection implements QueryRunner {
	protected abstract readonly session: Session;
	/** Creates and changes tables from code. */
	public readonly schema: SchemaBuilder;

	constructor(
		protected readonly executor: Executor,
		protected readonly parse: (text: string) => Statement[],
	) {
		this.schema = new SchemaBuilder(this);
	}

	/** Runs an already-parsed statement. Builders use this. */
	public execute(statement: Statement, parameters?: SqlParameters): Promise<QueryResult> {
		return this.executor.execute(statement, parameters, this.session);
	}

	/**
	 * Runs SQL and returns the last statement's result.
	 * - `query("SELECT * FROM players WHERE userId = ?", [123])`
	 * - `query("SELECT * FROM players WHERE userId = ?", 123)`: one value needs no array
	 * - `query("SELECT * FROM players WHERE name = :name", { name: "Alice" })`
	 * - `query(sql\`SELECT * FROM players WHERE userId = ${id}\`)`
	 * - `query(script.Parent["schema.sql"])`: a ModuleScript returning SQL
	 */
	public async query<T extends object = Row>(
		source: SqlSource,
		parameters?: SqlParameters | unknown,
	): Promise<QueryResult<T>> {
		const results = await this.exec(source, parameters);
		return <QueryResult<T>>(results[results.size() - 1] ?? {
			kind: "SELECT",
			rows: [],
			columns: [],
			affectedRows: 0,
			elapsed: 0,
			warnings: [],
		});
	}

	/** Runs every statement in the SQL and returns all their results, in order. */
	public async exec(source: SqlSource, parameters?: SqlParameters | unknown): Promise<QueryResult[]> {
		const [text, embedded] = loadSource(source);
		const resolved = normalizeParameters(parameters) ?? embedded;
		const results: QueryResult[] = [];
		for (const statement of this.parse(text))
			results.push(await this.executor.execute(statement, resolved, this.session));
		return results;
	}

	/** Runs SQL and returns the rows of its last statement. */
	public async rows<T extends object = Row>(source: SqlSource, parameters?: SqlParameters | unknown): Promise<T[]> {
		return (await this.query<T>(source, parameters)).rows;
	}

	/** Runs SQL and returns the first row of its last statement. */
	public async first<T extends object = Row>(
		source: SqlSource,
		parameters?: SqlParameters | unknown,
	): Promise<Maybe<T>> {
		return (await this.query<T>(source, parameters)).rows[0];
	}

	/** Starts a query builder on a table. */
	public table<T extends object = Row>(name: string): TableQuery<T> {
		return new TableQuery<T>(this, name);
	}

	/** Alias of `table`. */
	public from<T extends object = Row>(name: string): TableQuery<T> {
		return this.table<T>(name);
	}
}

/**
 * An open transaction. Its queries see their own changes; other servers see nothing until it commits.
 */
export class SequelTransaction extends Connection {
	protected readonly session = new Session();

	constructor(executor: Executor, parse: (text: string) => Statement[]) {
		super(executor, parse);
		this.session.begin();
	}

	/** Whether the transaction is still open. */
	public isActive(): boolean {
		return this.session.active;
	}

	public commit(): Promise<void> {
		return this.executor.commit(this.session);
	}

	public rollback(): void {
		this.session.clear();
	}
}

/**
 * A statement parsed once and run many times with different parameters.
 */
export class PreparedStatement {
	constructor(
		private readonly connection: Connection,
		private readonly statements: Statement[],
	) {}

	public async run<T extends object = Row>(parameters?: SqlParameters | unknown): Promise<QueryResult<T>> {
		const resolved = normalizeParameters(parameters);
		let last: Maybe<QueryResult> = undefined;
		for (const statement of this.statements) last = await this.connection.execute(statement, resolved);
		return <QueryResult<T>>(
			(last ?? { kind: "SELECT", rows: [], columns: [], affectedRows: 0, elapsed: 0, warnings: [] })
		);
	}

	public async rows<T extends object = Row>(parameters?: SqlParameters | unknown): Promise<T[]> {
		return (await this.run<T>(parameters)).rows;
	}

	public toSQL(): string {
		return this.statements.map(compileStatement).join(";\n");
	}
}

/**
 * A SQL database stored in a DataStore, Firebase, memory, or your own adapter.
 *
 * ```ts
 * const db = new Sequel({ adapter: new DataStoreAdapter("GameData") });
 * await db.query("CREATE TABLE IF NOT EXISTS players (userId INT PRIMARY KEY, coins INT DEFAULT 0)");
 * await db.table("players").upsert({ userId: player.UserId, coins: 100 });
 * print(await db.format("SELECT * FROM players ORDER BY coins DESC LIMIT 10"));
 * ```
 *
 * From Luau: `Sequel.new({ adapter = DataStoreAdapter.new("GameData") })`, then `db:query(...)`, which returns a Promise.
 */
export class Sequel extends Connection {
	/** Fires after a write with the table and statement kind. Transactions fire on commit with `"COMMIT"`. */
	public readonly changed: Signal<(tableName: string, kind: StatementKind) => void>;
	/**
	 * Fires with `table:key` when this server loses a lock it held: its refreshes failed long enough for the lock
	 * to expire, and another server may have taken it. Stop saving that player (kick them) when it fires.
	 */
	public readonly lockLost: Signal<(name: string) => void>;
	public readonly options: ResolvedSequelOptions;
	protected readonly session = new Session();
	private readonly storage: Storage;
	private readonly parseCache = new Map<string, Statement[]>();

	public static readonly raw = raw;
	public static readonly sql = sql;

	/**
	 * @param options Options, or just an adapter, or just a DataStore name: `new Sequel("GameData")`.
	 */
	constructor(options: SequelOptions | StorageAdapter | string) {
		const resolved = resolveOptions(options);
		const storage = new Storage(resolved.adapter, resolved);
		const changed = new Signal<(tableName: string, kind: StatementKind) => void>();
		const cache = new Map<string, Statement[]>();
		const executor = new Executor(storage, resolved, changed);
		super(executor, (text) => {
			const cached = cache.get(text);
			if (cached) return cached;
			const statements = Parser.parse(text);
			if (resolved.parseCacheSize > 0) {
				if (cache.size() >= resolved.parseCacheSize) cache.clear();
				cache.set(text, statements);
			}
			return statements;
		});
		this.options = resolved;
		this.storage = storage;
		this.changed = changed;
		this.parseCache = cache;
		this.lockLost = executor.locks.lost;
		if (resolved.releaseLocksOnClose && RunService.IsServer())
			pcall(() => game.BindToClose(() => executor.locks.releaseAll().await()));
	}

	/**
	 * @description Takes the session lock on one row, so only this server can write it while the table has
	 * `SESSION_LOCK`. Waits up to `wait` seconds (default `lockWait`) for another server to let go, then rejects
	 * with `ER_LOCK_WAIT_TIMEOUT`. A Player as the key locks by UserId.
	 *
	 * ```ts
	 * Players.PlayerAdded.Connect(async (player) => {
	 * 	await db.lock("players", player).catch(() => player.Kick("Your data is still saving, rejoin in a moment"));
	 * });
	 * ```
	 * @returns true when newly taken, false when this server already held it
	 */
	public lock(tableName: string, key: unknown, wait?: number): Promise<boolean> {
		return this.executor.lockRow(tableName, key, wait);
	}

	/** Releases a row's session lock. Resolves false when this server didn't hold it. */
	public unlock(tableName: string, key: unknown): Promise<boolean> {
		return this.executor.unlockRow(tableName, key);
	}

	/** Releases every lock this server holds. Runs on shutdown by itself unless `releaseLocksOnClose` is off. */
	public unlockAll(): Promise<number> {
		return this.executor.locks.releaseAll();
	}

	/** Whether this server holds a row's lock right now. */
	public async isLocked(tableName: string, key: unknown): Promise<boolean> {
		const [lockKey] = await this.executor.rowLock(tableName, key);
		return this.executor.locks.holds(lockKey);
	}

	/** The server holding a row's lock, or `undefined` when it's free. Reads storage. */
	public async lockOwner(tableName: string, key: unknown): Promise<Maybe<string>> {
		const [lockKey] = await this.executor.rowLock(tableName, key);
		return this.executor.locks.owner(lockKey);
	}

	/**
	 * @description How many bytes a table takes in each storage format, measured from its current rows, plus the
	 * format it uses now. Use it to decide whether COMPACT or PACKED is worth it for a table.
	 *
	 * ```ts
	 * print(await db.storageSize("players")); // { format = "COMPACT", json = 18432, compact = 7310, packed = 4022 }
	 * ```
	 */
	public async storageSize(tableName: string): Promise<StorageSize> {
		const schema = await this.executor.requireSchema(tableName);
		const indices: number[] = [];
		for (let index = 0; index < schema.shards; index++) indices.push(index);
		const shards = await this.storage.readShards(schema.name, indices);
		const size: StorageSize = { format: schema.storage ?? "JSON", json: 0, compact: 0, packed: 0 };
		const measure = (value: unknown): number => {
			if (typeIs(value, "buffer")) return buffer.len(value);
			return HttpService.JSONEncode(encodeValue(value)).size();
		};
		for (const rows of shards) {
			if (next(rows)[0] === undefined) continue;
			size.json += measure(this.storage.encodeAs(rows, "JSON"));
			size.compact += measure(this.storage.encodeAs(rows, "COMPACT"));
			size.packed += measure(this.storage.encodeAs(rows, "PACKED"));
		}
		return size;
	}

	/** Every lock this server holds, as `table:key`. */
	public heldLocks(): string[] {
		return this.executor.locks.heldNames();
	}

	/** Parses SQL once so it can run many times: `db.prepare("SELECT * FROM players WHERE userId = ?").rows(id)`. */
	public prepare(source: SqlSource): PreparedStatement {
		const [text] = loadSource(source);
		return new PreparedStatement(this, this.parse(text));
	}

	/**
	 * Runs `callback` in a transaction. It commits when `callback` finishes and rolls back if it throws.
	 * ```ts
	 * await db.transaction(async (trx) => {
	 * 	await trx.query("UPDATE players SET coins = coins - 50 WHERE userId = ?", buyer);
	 * 	await trx.query("UPDATE players SET coins = coins + 50 WHERE userId = ?", seller);
	 * });
	 * ```
	 */
	public async transaction<R>(callback: (transaction: SequelTransaction) => Awaitable<R>): Promise<R> {
		const transaction = new SequelTransaction(this.executor, this.parse);
		const [success, result] = pcall(() => {
			const value = callback(transaction);
			return Promise.is(value) ? (<Promise<R>>value).expect() : <R>value;
		});
		if (!success) {
			transaction.rollback();
			throw result;
		}
		if (transaction.isActive()) await transaction.commit();
		return <R>result;
	}

	/** Starts a transaction to commit or roll back yourself. */
	public begin(): SequelTransaction {
		return new SequelTransaction(this.executor, this.parse);
	}

	/** Commits a transaction left open with `BEGIN` on this connection. */
	public flush(): Promise<void> {
		return this.executor.commit(this.session);
	}

	/**
	 * Runs SQL once per database, ever: the name is recorded when it succeeds, and later calls are skipped.
	 * Safe to call on every server start. Returns whether it ran this time.
	 */
	public async migrate(name: string, source: SqlSource): Promise<boolean> {
		let claimed = false;
		await this.storage.updateCatalog((catalog) => {
			claimed = catalog.migrations[name] === undefined;
			if (claimed) catalog.migrations[name] = -1;
		});
		if (!claimed) return false;
		const [success, err] = pcall(() => this.exec(source).expect());
		await this.storage.updateCatalog((catalog) => {
			if (success) catalog.migrations[name] = os.time();
			else delete catalog.migrations[name];
		});
		if (!success) throw err;
		return true;
	}

	/** The names of every table. */
	public async tables(): Promise<string[]> {
		return (await this.storage.getCatalog()).tables;
	}

	public async hasTable(name: string): Promise<boolean> {
		return (await this.executor.findSchema(name)) !== undefined;
	}

	/** A table's schema: columns, primary key, shard count and AUTO_INCREMENT counter. */
	public async describe(name: string): Promise<Maybe<TableSchema>> {
		return this.executor.findSchema(name);
	}

	/**
	 * Formats a result, a list of rows, or the result of running SQL text as a readable table.
	 * ```ts
	 * print(await db.format("SELECT * FROM players"));
	 * ```
	 */
	public async format(
		source: QueryResult<object> | object[] | SqlSource,
		options?: FormatOptions | FormatStyle,
	): Promise<string> {
		if (isString(source) || isModuleScript(source) || isSqlQuery(source))
			return Sequel.formatResult(await this.query(source), options);
		return Sequel.formatResult(<QueryResult | Row[]>(<unknown>source), options);
	}

	/**
	 * Prints a result, rows, or the result of running SQL text as a table. The table starts on its own line, so
	 * Studio's timestamp doesn't push the top border out of line.
	 * ```ts
	 * await db.print("SELECT * FROM players");
	 * ```
	 */
	public async print(
		source: QueryResult<object> | object[] | SqlSource,
		options?: FormatOptions | FormatStyle,
	): Promise<string> {
		const text = await this.format(source, options);
		print(`
${text}`);
		return text;
	}

	/** Formats a result or rows as a readable table, without a database. `style` may be given on its own. */
	public static readonly formatResult = (
		source: QueryResult<object> | object[],
		options?: FormatOptions | FormatStyle,
	): string => {
		const resolved: Maybe<FormatOptions> = isString(options) ? { style: options } : options;
		if (isObject(source) && isString((<QueryResult>source).kind) && (<QueryResult>source).rows !== undefined)
			return TableFormatter.fromResult(<QueryResult>(<unknown>source), resolved).build();
		return TableFormatter.fromRows(<Row[]>(<unknown>source), undefined, resolved).build();
	};

	/** Every table and its rows as readable text, like running `SELECT * FROM` each one. */
	public async dump(options?: FormatOptions | FormatStyle): Promise<string> {
		const sections: string[] = [];
		for (const name of await this.tables()) {
			const result = await this.query(`SELECT * FROM ${quoteIdentifier(name)}`);
			sections.push(`${name}\n${Sequel.formatResult(result, options)}`);
		}
		return sections.join("\n\n");
	}

	/**
	 * Every table as SQL (CREATE TABLE and INSERT statements), like `mysqldump`. Run the text with `exec` to
	 * restore it, in this database or another.
	 */
	public async dumpSQL(): Promise<string> {
		const lines = [
			`-- Sequel dump of database '${this.options.name}'`,
			`-- ${os.date("!%Y-%m-%d %H:%M:%S")} UTC`,
			"",
		];
		for (const name of await this.tables()) {
			const schema = await this.executor.findSchema(name);
			if (!schema) continue;
			lines.push(`DROP TABLE IF EXISTS ${quoteIdentifier(name)};`);
			lines.push(`${compileCreateTable(schema)};`);
			const rows = await this.executor.readTable(schema, this.session);
			const columns = schema.columns.filter((column) => !column.hidden).map((column) => column.name);
			const header = `INSERT INTO ${quoteIdentifier(name)} (${columns.map(quoteIdentifier).join(", ")}) VALUES`;
			for (let start = 0; start < rows.size(); start += 100) {
				const chunk: string[] = [];
				for (let index = start; index < math.min(start + 100, rows.size()); index++)
					chunk.push(`(${columns.map((column) => compileValue(rows[index][column])).join(", ")})`);
				lines.push(`${header}\n${chunk.join(",\n")};`);
			}
			lines.push("");
		}
		return lines.join("\n");
	}

	/** Forgets cached rows and schemas, so the next reads go to storage. */
	/**
	 * @description Registers a data template, such as your default player data, for `CREATE TABLE ... LIKE name`
	 * and `ALTER TABLE ... ADD COLUMNS LIKE name`. Accepts the data, or a ModuleScript that returns it.
	 * `IMPORT` does the same from inside SQL.
	 *
	 * ```ts
	 * db.define("playerData", { coins: 0, level: 1, inventory: [] });
	 * await db.query("CREATE TABLE IF NOT EXISTS players LIKE playerData (userId BIGINT PRIMARY KEY)");
	 * ```
	 */
	public define(name: string, template: object | ModuleScript, exportName?: string): this {
		this.executor.define(name, loadTemplate(template, exportName, `The template '${name}'`));
		return this;
	}

	/** The columns a template turns into, without creating anything. Handy to check what `LIKE` will make. */
	public inferColumns(template: string | object): ColumnDefinition[] {
		const data = isString(template) ? this.executor.getTemplate(template) : template;
		if (data === undefined) throw sequelError("ER_WRONG_ARGUMENTS", `There's no template named '${template}'`);
		return inferColumns(data).columns;
	}

	public clearCache(): void {
		this.storage.clearCache();
		this.parseCache.clear();
	}

	/** Checks if a thrown value is a Sequel error, optionally with a specific code like `"ER_DUP_ENTRY"`. */
	public static readonly isError = (value: unknown, code?: Parameters<typeof isSequelErrorCode>[1]): boolean =>
		code !== undefined ? isSequelErrorCode(value, code) : isSequelError(value);
}
