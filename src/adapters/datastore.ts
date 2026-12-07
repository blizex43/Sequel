import { DataStoreService } from "@rbxts/services";
import type { Maybe } from "../types/utility";
import { isSequelError, sequelError } from "../utility/errors";
import { retry } from "../utility/promise";
import type { RetryOptions, StorageAdapter } from "./adapter";

export interface DataStoreAdapterOptions extends RetryOptions {
	/** The DataStore scope, when a name is given instead of a DataStore. */
	scope?: string;
	/** Seconds to wait for request budget before sending anyway. */
	budgetTimeout?: number;
	/** Save buffers as buffers (DataStores accept them). Set false to save them as base64 text instead. */
	supportsBuffers?: boolean;
}

/**
 * Stores data in a Roblox DataStore. Writes use `UpdateAsync`, so servers never overwrite each other's changes.
 * Requests wait for DataStore budget and retry with backoff when Roblox throttles or fails them.
 */
export class DataStoreAdapter implements StorageAdapter {
	public readonly name = "DataStore";
	public readonly keySeparator = ":";
	public readonly supportsBuffers: boolean;
	public readonly maxKeyLength = 50;
	public readonly dataStore: DataStore;
	private readonly retries: number;
	private readonly retryDelay: number;
	private readonly budgetTimeout: number;

	constructor(dataStore: DataStore | string, options: DataStoreAdapterOptions = {}) {
		this.dataStore = typeIs(dataStore, "string")
			? DataStoreService.GetDataStore(dataStore, options.scope)
			: dataStore;
		this.retries = options.retries ?? 5;
		this.retryDelay = options.retryDelay ?? 1;
		this.budgetTimeout = options.budgetTimeout ?? 10;
		this.supportsBuffers = options.supportsBuffers ?? true;
	}

	public async get<T>(key: string): Promise<Maybe<T>> {
		return this.request(Enum.DataStoreRequestType.GetAsync, `GetAsync(${key})`, () => {
			const [value] = this.dataStore.GetAsync<T>(key);
			return value;
		});
	}

	public async set<T>(key: string, value: T): Promise<void> {
		await this.request(Enum.DataStoreRequestType.SetIncrementAsync, `SetAsync(${key})`, () => {
			this.dataStore.SetAsync(key, value);
		});
	}

	public async update<T>(key: string, transform: (current: Maybe<T>) => Maybe<T>): Promise<Maybe<T>> {
		return this.request(Enum.DataStoreRequestType.UpdateAsync, `UpdateAsync(${key})`, () => {
			const [value] = this.dataStore.UpdateAsync<T, T>(key, (current) => $tuple(transform(current)));
			return value;
		});
	}

	public async remove(key: string): Promise<void> {
		await this.request(Enum.DataStoreRequestType.SetIncrementAsync, `RemoveAsync(${key})`, () => {
			this.dataStore.RemoveAsync(key);
		});
	}

	private async request<T>(requestType: Enum.DataStoreRequestType, label: string, callback: () => T): Promise<T> {
		const [success, result] = pcall(() =>
			retry(
				() => {
					this.waitForBudget(requestType);
					return callback();
				},
				this.retries,
				this.retryDelay,
				(err) => !isSequelError(err),
			).expect(),
		);
		if (success) return result;
		if (isSequelError(result)) throw result;
		throw sequelError("ER_STORAGE", `${label} failed after ${this.retries} attempts: ${result}`);
	}

	private waitForBudget(requestType: Enum.DataStoreRequestType): void {
		const deadline = os.clock() + this.budgetTimeout;
		while (DataStoreService.GetRequestBudgetForRequestType(requestType) < 1 && os.clock() < deadline)
			task.wait(0.25);
	}
}
