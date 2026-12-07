import type { Awaitable, Maybe } from "../types/utility";

/**
 * Where Sequel keeps its data. Implement this to store data anywhere: every method may return a Promise or,
 * from Luau, a plain value (yielding is fine).
 *
 * Methods are called with `:` from Luau, so define them as `function Adapter:get(key)`.
 */
export interface StorageAdapter {
	/** Shown in errors and `verbose` logs. */
	readonly name: string;
	/** Joins the parts of a key, e.g. `default/r/users/3`. */
	readonly keySeparator: string;
	/** The longest key the storage accepts. DataStores allow 50 characters. */
	readonly maxKeyLength?: number;
	/**
	 * Whether the storage keeps Luau buffers as they are. When false (the default), buffers in rows are saved as
	 * base64 text inside a tagged table, which any JSON storage can hold.
	 */
	readonly supportsBuffers?: boolean;

	get<T>(key: string): Awaitable<Maybe<T>>;
	set<T>(key: string, value: T): Awaitable<void>;
	/**
	 * Atomically reads the latest value, passes it to `transform` and saves what it returns, like `UpdateAsync`.
	 * `transform` may be called more than once if another server writes first, and must not yield.
	 * Returning `undefined` from `transform` cancels the write.
	 * @returns The saved value
	 */
	update<T>(key: string, transform: (current: Maybe<T>) => Maybe<T>): Awaitable<Maybe<T>>;
	remove(key: string): Awaitable<void>;
}

export interface RetryOptions {
	/** How many times to try a failed request. */
	retries?: number;
	/** Seconds to wait after the first failure; doubles after each one. */
	retryDelay?: number;
}
