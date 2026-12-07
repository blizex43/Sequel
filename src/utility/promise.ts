import { isPromise } from "./t-isA";

/**
 * @description Wraps a value in a resolved Promise unless it already is one. Lets custom adapters written in Luau
 * return plain values (yielding is fine) instead of Promises.
 */
export function toPromise<T>(value: T | Promise<T>): Promise<T> {
	return isPromise(value) ? <Promise<T>>value : Promise.resolve(<T>value);
}

/**
 * @description Calls `callback` until it succeeds, waiting longer after each failure (`baseDelay`, then double).
 * `shouldRetry` can stop early for errors that will never succeed.
 */
export async function retry<T>(
	callback: () => T,
	attempts: number,
	baseDelay: number,
	shouldRetry: (err: unknown) => boolean = () => true,
): Promise<T> {
	let lastError: unknown;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		const [success, result] = pcall(callback);
		if (success) return <T>result;
		lastError = result;
		if (!shouldRetry(result) || attempt === attempts) break;
		task.wait(baseDelay * 2 ** (attempt - 1));
	}
	throw lastError;
}

/**
 * @description Waits for every promise and returns their values in order (a typed `Promise.all`).
 */
export async function all<T>(promises: Promise<T>[]): Promise<T[]> {
	const results = await Promise.all(promises);
	return <T[]>(<unknown>results);
}
