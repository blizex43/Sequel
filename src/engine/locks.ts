import { HttpService } from "@rbxts/services";
import type { StorageAdapter } from "../adapters/adapter";
import type { ResolvedSequelOptions } from "../types/sequel-types";
import type { Maybe } from "../types/utility";
import { sequelError } from "../utility/errors";
import { toPromise } from "../utility/promise";
import { Signal } from "../utility/signal";

/** What's saved for a lock. `expires` is unix time, so every server reads it the same way. */
export interface LockRecord {
	owner: string;
	expires: number;
	acquiredAt: number;
}

interface HeldLock {
	key: string;
	name: string;
	/** os.clock() time after which this server stops trusting the lock if it couldn't refresh it. */
	deadline: number;
}

export type AcquireStatus = "acquired" | "alreadyHeld" | "timedOut";

function createOwnerId(): string {
	const [hasJob, job] = pcall(() => game.JobId);
	const jobId = hasJob && typeIs(job, "string") && job !== "" ? job : "studio";
	const [success, guid] = pcall(() => HttpService.GenerateGUID(false));
	return `${jobId}:${success && typeIs(guid, "string") ? guid : string.format("%08x%08x", math.random(0, 0x7fffffff), math.random(0, 0x7fffffff))}`;
}

/**
 * Session locks: a lock record per locked row, written with the adapter's atomic `update`. A record is free when
 * it's missing, released, or expired. The owner refreshes its locks every `lockHeartbeat` seconds; a server that
 * crashes stops refreshing, so its locks expire after `lockLifetime` seconds and another server can take them.
 *
 * The owner stops trusting a lock `lockHeartbeat` seconds before it could expire, so two servers never both
 * believe they hold it, even when refreshes fail.
 */
export class LockManager {
	public readonly ownerId = createOwnerId();
	/** Fires with the lock name when this server loses a lock it held (another server took it after it expired). */
	public readonly lost = new Signal<(name: string) => void>();

	private readonly held = new Map<string, HeldLock>();
	private heartbeatRunning = false;

	constructor(
		private readonly adapter: StorageAdapter,
		private readonly options: ResolvedSequelOptions,
	) {}

	private isFree(record: Maybe<LockRecord>, now: number): boolean {
		return record === undefined || record.owner === "" || record.owner === this.ownerId || record.expires <= now;
	}

	/** Tries once. Returns who holds the lock when it's taken. */
	private async tryAcquire(key: string): Promise<[boolean, Maybe<LockRecord>]> {
		let taken: Maybe<LockRecord>;
		let won = false;
		await toPromise(
			this.adapter.update<LockRecord>(key, (current) => {
				const now = os.time();
				won = this.isFree(current, now);
				if (!won) {
					taken = current;
					return undefined;
				}
				taken = undefined;
				return {
					owner: this.ownerId,
					expires: now + this.options.lockLifetime,
					acquiredAt: current?.owner === this.ownerId ? current.acquiredAt : now,
				};
			}),
		);
		return [won, taken];
	}

	/**
	 * @description Takes a lock, waiting up to `wait` seconds for its owner to release it or for it to expire.
	 * `wait` 0 tries once; a negative `wait` waits forever.
	 */
	public async acquire(key: string, name: string, wait: number): Promise<AcquireStatus> {
		const existing = this.held.get(key);
		if (existing && existing.deadline > os.clock()) return "alreadyHeld";

		const started = os.clock();
		while (true) {
			const attempt = os.clock();
			const [won, holder] = await this.tryAcquire(key);
			if (won) {
				this.held.set(key, { key, name, deadline: attempt + this.trustTime() });
				this.startHeartbeat();
				return "acquired";
			}
			const waited = os.clock() - started;
			if (wait >= 0 && waited >= wait) {
				if (this.options.verbose && holder)
					print(`[Sequel] Lock '${name}' is held by ${holder.owner} until ${holder.expires}`);
				return "timedOut";
			}
			const remaining = wait < 0 ? math.huge : wait - waited;
			task.wait(math.min(this.options.lockRetryInterval, remaining));
		}
	}

	/** Releases a lock this server holds. Returns false when it wasn't held. */
	public async release(key: string): Promise<boolean> {
		if (!this.held.has(key)) return false;
		this.held.delete(key);
		await toPromise(
			this.adapter.update<LockRecord>(key, (current) => {
				if (current === undefined || current.owner !== this.ownerId) return undefined;
				return { owner: "", expires: 0, acquiredAt: 0 };
			}),
		);
		return true;
	}

	public async releaseAll(): Promise<number> {
		const keys: string[] = [];
		for (const [key] of this.held) keys.push(key);
		const releases = keys.map((key) => this.release(key));
		for (const release of releases) await release;
		return keys.size();
	}

	/** Whether this server holds the lock and can still trust it. Doesn't touch storage, so it's instant. */
	public holds(key: string): boolean {
		const lock = this.held.get(key);
		return lock !== undefined && lock.deadline > os.clock();
	}

	/** Reads who holds a lock right now, or `undefined` when it's free. */
	public async owner(key: string): Promise<Maybe<string>> {
		const record = await toPromise(this.adapter.get<LockRecord>(key));
		if (record === undefined || record.owner === "" || record.expires <= os.time()) return undefined;
		return record.owner;
	}

	public heldNames(): string[] {
		const names: string[] = [];
		for (const [, lock] of this.held) if (lock.deadline > os.clock()) names.push(lock.name);
		return names;
	}

	private trustTime(): number {
		return math.max(this.options.lockLifetime - this.options.lockHeartbeat, this.options.lockLifetime / 2);
	}

	private markLost(lock: HeldLock): void {
		if (this.held.get(lock.key) !== lock) return;
		this.held.delete(lock.key);
		this.lost.Fire(lock.name);
	}

	private async refresh(lock: HeldLock): Promise<void> {
		const attempt = os.clock();
		let stillOurs = false;
		const [success] = pcall(() =>
			toPromise(
				this.adapter.update<LockRecord>(lock.key, (current) => {
					stillOurs = current !== undefined && current.owner === this.ownerId;
					if (!stillOurs) return undefined;
					return {
						owner: this.ownerId,
						expires: os.time() + this.options.lockLifetime,
						acquiredAt: current!.acquiredAt,
					};
				}),
			).expect(),
		);
		if (this.held.get(lock.key) !== lock) return;
		if (success && stillOurs) lock.deadline = attempt + this.trustTime();
		else if (success || lock.deadline <= os.clock()) this.markLost(lock);
	}

	private startHeartbeat(): void {
		if (this.heartbeatRunning) return;
		this.heartbeatRunning = true;
		task.spawn(() => {
			while (this.held.size() > 0) {
				task.wait(this.options.lockHeartbeat);
				const locks: HeldLock[] = [];
				for (const [, lock] of this.held) locks.push(lock);
				for (const lock of locks) {
					const [success, problem] = pcall(() => this.refresh(lock).expect());
					if (!success && this.options.verbose)
						warn(`[Sequel] Couldn't refresh lock '${lock.name}': ${problem}`);
				}
			}
			this.heartbeatRunning = false;
		});
	}

	public static readonly timeoutError = (name: string, owner: Maybe<string>) =>
		sequelError(
			"ER_LOCK_WAIT_TIMEOUT",
			`Lock wait timeout for '${name}'${owner !== undefined ? `: another server (${owner}) holds it` : ""}`,
		);
}
