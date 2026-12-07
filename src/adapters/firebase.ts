import { HttpService as http } from "@rbxts/services";
import type { Maybe } from "../types/utility";
import { isSequelError, sequelError } from "../utility/errors";
import type { RetryOptions, StorageAdapter } from "./adapter";

type HttpMethod = "GET" | "PUT" | "DELETE";

export interface FirebaseAdapterOptions extends RetryOptions {
	/** The query parameter the authorization is sent in: `auth` for a database secret or ID token, `access_token` for OAuth. */
	authParameter?: string;
	/** How many times `update` retries when another server changed the value first. */
	maxConflicts?: number;
}

/**
 * Stores data in a Firebase Realtime Database through its REST API.
 *
 * `update` is a real compare-and-swap: it reads the value with its ETag and writes with `if-match`, so the write only
 * happens if nobody changed the value in between. On a conflict Firebase sends back the latest value, and the
 * transform runs again on it, the same way `UpdateAsync` works.
 */
export class FirebaseAdapter implements StorageAdapter {
	public readonly name = "Firebase";
	public readonly keySeparator = "/";
	private readonly baseUrl: string;
	private readonly authQuery: string;
	private readonly retries: number;
	private readonly retryDelay: number;
	private readonly maxConflicts: number;

	/**
	 * @param url The database URL, e.g. `https://my-game-default-rtdb.firebaseio.com`
	 * @param authorization A database secret, ID token or access token. Leave empty for a public database.
	 */
	constructor(url: string, authorization?: string, options: FirebaseAdapterOptions = {}) {
		this.baseUrl = url.gsub("/+$", "")[0];
		this.authQuery =
			authorization !== undefined && authorization !== ""
				? `?${options.authParameter ?? "auth"}=${http.UrlEncode(authorization)}`
				: "";
		this.retries = options.retries ?? 5;
		this.retryDelay = options.retryDelay ?? 1;
		this.maxConflicts = options.maxConflicts ?? 25;
	}

	public async get<T>(key: string): Promise<Maybe<T>> {
		const response = this.request("GET", key);
		this.assertSuccess(response, "GET", key);
		return <Maybe<T>>this.decode(response.Body);
	}

	public async set<T>(key: string, value: T): Promise<void> {
		const response = this.request("PUT", key, http.JSONEncode(value));
		this.assertSuccess(response, "PUT", key);
	}

	public async update<T>(key: string, transform: (current: Maybe<T>) => Maybe<T>): Promise<Maybe<T>> {
		let response = this.request("GET", key, undefined, { "X-Firebase-ETag": "true" });
		for (let attempt = 1; attempt <= this.maxConflicts; attempt++) {
			this.assertSuccess(response, "GET", key);
			const etag = this.getHeader(response, "etag");
			const current = <Maybe<T>>this.decode(response.Body);
			const updated = transform(current);
			if (updated === undefined) return current;
			if (etag === undefined)
				throw sequelError(
					"ER_STORAGE",
					`Firebase didn't return an ETag for '${key}', so it can't update safely.`,
				);

			const write = this.request("PUT", key, http.JSONEncode(updated), {
				"if-match": etag,
				"X-Firebase-ETag": "true",
			});
			if (write.StatusCode === 412) {
				// Someone else wrote first. Firebase sends the latest value and its ETag: run the transform again on it.
				response = write;
				continue;
			}
			this.assertSuccess(write, "PUT", key);
			return <Maybe<T>>this.decode(write.Body);
		}
		throw sequelError(
			"ER_LOCK_WAIT_TIMEOUT",
			`'${key}' changed ${this.maxConflicts} times while updating it. Try again, or use more shards.`,
		);
	}

	public async remove(key: string): Promise<void> {
		const response = this.request("DELETE", key);
		this.assertSuccess(response, "DELETE", key);
	}

	private endpoint(key: string): string {
		return `${this.baseUrl}/${key}.json${this.authQuery}`;
	}

	private request(
		method: HttpMethod,
		key: string,
		body?: string,
		headers?: Record<string, string>,
	): RequestAsyncResponse {
		let lastError: unknown;
		for (let attempt = 1; attempt <= this.retries; attempt++) {
			const [success, response] = pcall(() =>
				http.RequestAsync({
					Url: this.endpoint(key),
					Method: method,
					Body: body,
					Headers: { "Content-Type": "application/json", ...headers },
				}),
			);
			if (success) {
				const retryable = response.StatusCode === 429 || response.StatusCode >= 500;
				if (!retryable || attempt === this.retries) return response;
				lastError = `${response.StatusCode} ${response.StatusMessage}`;
			} else {
				if (isSequelError(response)) throw response;
				lastError = response;
			}
			task.wait(this.retryDelay * 2 ** (attempt - 1));
		}
		throw sequelError(
			"ER_STORAGE",
			`Firebase ${method} '${key}' failed after ${this.retries} attempts: ${lastError}`,
		);
	}

	private assertSuccess(response: RequestAsyncResponse, method: HttpMethod, key: string): void {
		if (response.StatusCode >= 200 && response.StatusCode < 300) return;
		throw sequelError(
			"ER_STORAGE",
			`Firebase ${method} '${key}' returned ${response.StatusCode} ${response.StatusMessage}: ${response.Body}`,
		);
	}

	private getHeader(response: RequestAsyncResponse, name: string): Maybe<string> {
		for (const [header, value] of pairs(response.Headers)) if (header.lower() === name) return value;
		return undefined;
	}

	private decode(body: string): unknown {
		if (body === "" || body === "null") return undefined;
		return http.JSONDecode(body);
	}
}
