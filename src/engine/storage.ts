import Object from "@rbxts/object-utils";
import type { StorageAdapter } from "../adapters/adapter";
import type { Catalog, ResolvedSequelOptions, TableSchema } from "../types/sequel-types";
import type { Maybe } from "../types/utility";
import { sequelError } from "../utility/errors";
import { all, toPromise } from "../utility/promise";
import { isArray, isObject } from "../utility/t-isA";

/** A stored row: column name to encoded value. */
export type EncodedRow = Record<string, unknown>;
/** One shard: encoded primary key to row. */
export type ShardRows = Record<string, EncodedRow>;
/**
 * Changes a shard in place and returns how many rows it changed. It may run more than once (when another server
 * wrote first), so it must only depend on the rows it's given.
 */
export type ShardMutator = (rows: ShardRows) => number;

interface CacheEntry<T> {
	value: T;
	expires: number;
}

interface PendingShard {
	table: string;
	mutators: ShardMutator[];
}

/**
 * The state of one connection: whether a transaction is open, and the changes it has made so far.
 */
export class Session {
	public active = false;
	/** Shard key to the shard as this transaction sees it. */
	public readonly overlay = new Map<string, ShardRows>();
	/** Shard key to the changes to replay on commit, in order. */
	public readonly pending = new Map<string, PendingShard>();

	public begin(): void {
		this.clear();
		this.active = true;
	}

	public clear(): void {
		this.active = false;
		this.overlay.clear();
		this.pending.clear();
	}
}

function normalizeCatalog(value: unknown): Catalog {
	const record = isObject(value) ? <Partial<Catalog>>value : {};
	return {
		tables: isArray(record.tables) ? [...record.tables] : [],
		migrations: isObject(record.migrations) ? record.migrations : {},
	};
}

function normalizeSchema(value: unknown): Maybe<TableSchema> {
	if (!isObject(value)) return undefined;
	const schema = <TableSchema>value;
	if (!isArray(schema.columns)) return undefined;
	return schema;
}

/**
 * Lays Sequel's data out in the adapter:
 * - `<db>/catalog`: the table list and applied migrations
 * - `<db>/s/<table>`: a table's schema and AUTO_INCREMENT counter
 * - `<db>/r/<table>/<n>`: shard `n` of a table's rows, keyed by encoded primary key
 *
 * Every write goes through the adapter's atomic `update`, so concurrent servers merge instead of overwriting.
 */
export class Storage {
	private readonly schemaCache = new Map<string, CacheEntry<Maybe<TableSchema>>>();
	private readonly shardCache = new Map<string, CacheEntry<ShardRows>>();
	private readonly separator: string;

	constructor(
		public readonly adapter: StorageAdapter,
		private readonly options: ResolvedSequelOptions,
	) {
		this.separator = adapter.keySeparator ?? "/";
	}

	// Keys

	private key(...parts: string[]): string {
		const key = this.options.name + this.separator + parts.join(this.separator);
		const maxLength = this.adapter.maxKeyLength;
		if (maxLength !== undefined && key.size() > maxLength)
			throw sequelError(
				"ER_KEY_TOO_LONG",
				`The key '${key}' is longer than ${this.adapter.name} allows (${maxLength}). Use a shorter database or table name.`,
			);
		return key;
	}

	/** Where a session lock lives: `<db>/l/<table>/<key>`. */
	public lockKey(tableName: string, encodedKey: string): string {
		return this.key("l", tableName, encodedKey);
	}

	public catalogKey(): string {
		return this.key("catalog");
	}

	public schemaKey(tableName: string): string {
		return this.key("s", tableName);
	}

	public shardKey(tableName: string, index: number): string {
		return this.key("r", tableName, tostring(index));
	}

	// Catalog

	public async getCatalog(): Promise<Catalog> {
		return normalizeCatalog(await toPromise(this.adapter.get<Catalog>(this.catalogKey())));
	}

	public async updateCatalog(mutator: (catalog: Catalog) => void): Promise<Catalog> {
		const updated = await toPromise(
			this.adapter.update<Catalog>(this.catalogKey(), (current) => {
				const catalog = normalizeCatalog(current);
				mutator(catalog);
				return catalog;
			}),
		);
		return normalizeCatalog(updated);
	}

	// Schemas

	public async getSchema(tableName: string, fresh: boolean = false): Promise<Maybe<TableSchema>> {
		const cached = this.schemaCache.get(tableName);
		if (!fresh && cached && cached.expires > os.clock()) return cached.value;
		const schema = normalizeSchema(await toPromise(this.adapter.get<TableSchema>(this.schemaKey(tableName))));
		this.cacheSchema(tableName, schema);
		return schema;
	}

	public async setSchema(schema: TableSchema): Promise<void> {
		await toPromise(this.adapter.set(this.schemaKey(schema.name), schema));
		this.cacheSchema(schema.name, schema);
	}

	/** Atomically changes a schema. `mutator` may run more than once. */
	public async updateSchema(tableName: string, mutator: (schema: TableSchema) => void): Promise<TableSchema> {
		const updated = normalizeSchema(
			await toPromise(
				this.adapter.update<TableSchema>(this.schemaKey(tableName), (current) => {
					const schema = normalizeSchema(current);
					if (!schema)
						throw sequelError(
							"ER_NO_SUCH_TABLE",
							`Table '${this.options.name}.${tableName}' doesn't exist`,
						);
					mutator(schema);
					schema.version = (schema.version ?? 0) + 1;
					schema.updatedAt = os.time();
					return schema;
				}),
			),
		);
		if (!updated) throw sequelError("ER_NO_SUCH_TABLE", `Table '${this.options.name}.${tableName}' doesn't exist`);
		this.cacheSchema(tableName, updated);
		return updated;
	}

	public async removeSchema(tableName: string): Promise<void> {
		await toPromise(this.adapter.remove(this.schemaKey(tableName)));
		this.schemaCache.delete(tableName);
	}

	/**
	 * @description Reserves `count` AUTO_INCREMENT values in one atomic write and returns the first.
	 * The counter also moves past `highestExplicit` when rows were inserted with their own ids, as MySQL does.
	 */
	public async reserveIds(tableName: string, count: number, highestExplicit: number = 0): Promise<number> {
		let first = 1;
		await this.updateSchema(tableName, (schema) => {
			const nextId = math.max(schema.autoIncrement ?? 1, highestExplicit + 1);
			first = nextId;
			schema.autoIncrement = nextId + count;
		});
		return first;
	}

	private cacheSchema(tableName: string, schema: Maybe<TableSchema>): void {
		this.schemaCache.set(tableName, { value: schema, expires: os.clock() + this.options.schemaCacheLifetime });
	}

	// Shards

	public async readShard(tableName: string, index: number, session?: Session): Promise<ShardRows> {
		const key = this.shardKey(tableName, index);
		const overlay = session?.active ? session.overlay.get(key) : undefined;
		if (overlay) return overlay;
		const cached = this.shardCache.get(key);
		if (cached && cached.expires > os.clock()) return cached.value;
		const rows = (await toPromise(this.adapter.get<ShardRows>(key))) ?? {};
		this.cacheShard(key, rows);
		return rows;
	}

	/** Reads several shards at once. */
	public async readShards(tableName: string, indices: number[], session?: Session): Promise<ShardRows[]> {
		if (indices.size() === 1) return [await this.readShard(tableName, indices[0], session)];
		return all(indices.map((index) => this.readShard(tableName, index, session)));
	}

	/**
	 * @description Changes one shard atomically and returns the number of rows `mutator` reported changing.
	 * Inside a transaction the change is applied to the transaction's view now and replayed on commit.
	 */
	public async mutateShard(
		tableName: string,
		index: number,
		mutator: ShardMutator,
		session?: Session,
	): Promise<number> {
		const key = this.shardKey(tableName, index);
		if (session?.active) {
			const current = session.overlay.get(key) ?? Object.deepCopy(await this.readShard(tableName, index));
			const changed = mutator(current);
			session.overlay.set(key, current);
			const pending = session.pending.get(key);
			if (pending) pending.mutators.push(mutator);
			else session.pending.set(key, { table: tableName, mutators: [mutator] });
			return changed;
		}

		let changed = 0;
		const updated = await toPromise(
			this.adapter.update<ShardRows>(key, (current) => {
				const rows = current ?? {};
				changed = mutator(rows);
				return rows;
			}),
		);
		this.cacheShard(key, updated ?? {});
		return changed;
	}

	public async clearShards(tableName: string, shards: number): Promise<void> {
		const removals: Promise<void>[] = [];
		for (let index = 0; index < shards; index++) {
			const key = this.shardKey(tableName, index);
			this.shardCache.delete(key);
			removals.push(toPromise(this.adapter.remove(key)));
		}
		await Promise.all(removals);
	}

	public async writeShard(tableName: string, index: number, rows: ShardRows): Promise<void> {
		const key = this.shardKey(tableName, index);
		await toPromise(this.adapter.set(key, rows));
		this.cacheShard(key, rows);
	}

	/**
	 * @description Replays a transaction's changes. Each shard is written atomically; shards are written one after another.
	 * @returns The tables that changed
	 */
	public async commit(session: Session): Promise<string[]> {
		const tables = new Set<string>();
		const pending: [string, PendingShard][] = [];
		for (const entry of session.pending) pending.push(entry);
		session.clear();
		for (const [key, entry] of pending) {
			const updated = await toPromise(
				this.adapter.update<ShardRows>(key, (current) => {
					const rows = current ?? {};
					for (const mutator of entry.mutators) mutator(rows);
					return rows;
				}),
			);
			this.cacheShard(key, updated ?? {});
			tables.add(entry.table);
		}
		const changed: string[] = [];
		for (const tableName of tables) changed.push(tableName);
		return changed;
	}

	private cacheShard(key: string, rows: ShardRows): void {
		if (this.options.cacheLifetime > 0)
			this.shardCache.set(key, { value: rows, expires: os.clock() + this.options.cacheLifetime });
	}

	/** Forgets every cached schema and shard. */
	public clearCache(): void {
		this.schemaCache.clear();
		this.shardCache.clear();
	}
}
