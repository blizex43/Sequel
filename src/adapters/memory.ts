import Object from "@rbxts/object-utils";
import type { Maybe } from "../types/utility";
import type { StorageAdapter } from "./adapter";

/**
 * Keeps data in this server's memory. Nothing is saved when the server shuts down.
 * Use it for tests, Studio work without API access, and data that only lives for one session.
 */
export class MemoryAdapter implements StorageAdapter {
	public readonly name = "Memory";
	public readonly keySeparator = "/";
	public readonly supportsBuffers: boolean;
	private readonly store = new Map<string, unknown>();

	/** @param options `supportsBuffers: false` stores buffers as base64 text, the way JSON storage like Firebase does. */
	constructor(options: { supportsBuffers?: boolean } = {}) {
		this.supportsBuffers = options.supportsBuffers ?? true;
	}

	/** Returns the stored value itself, without copying: don't change it. Sequel only reads what `get` returns. */
	public get<T>(key: string): Maybe<T> {
		return <Maybe<T>>this.store.get(key);
	}

	public set<T>(key: string, value: T): void {
		this.store.set(key, this.copy(value));
	}

	public update<T>(key: string, transform: (current: Maybe<T>) => Maybe<T>): Maybe<T> {
		const updated = transform(<Maybe<T>>this.copy(this.store.get(key)));
		if (updated === undefined) return <Maybe<T>>this.store.get(key);
		this.store.set(key, updated);
		return updated;
	}

	public remove(key: string): void {
		this.store.delete(key);
	}

	/** Every key and value stored, for debugging. */
	public snapshot(): Record<string, unknown> {
		const snapshot: Record<string, unknown> = {};
		for (const [key, value] of this.store) snapshot[key] = this.copy(value);
		return snapshot;
	}

	/** Deletes everything. */
	public clear(): void {
		this.store.clear();
	}

	private copy<T>(value: T): T {
		return typeIs(value, "table") ? <T>Object.deepCopy(<object>value) : value;
	}
}
