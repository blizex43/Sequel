/**
 * @description Makes a value safe to use as an object key in any storage: Firebase forbids `. $ # [ ] /` in keys
 * and turns objects with number-like keys into arrays. Every key gets a `_` prefix and unsafe characters become `%XX`.
 */
export function encodeKey(value: string): string {
	return "_" + value.gsub("[%.%$#%[%]/%%:]", (character) => string.format("%%%02X", string.byte(character)[0]))[0];
}

/**
 * @description Reverses `encodeKey`.
 */
export function decodeKey(key: string): string {
	return key.sub(2).gsub("%%(%x%x)", (hex) => string.char(tonumber(hex, 16)!))[0];
}

/**
 * @description A fast, stable string hash (djb2). The same text always gives the same number on every server.
 */
export function hashString(value: string): number {
	let hash = 5381;
	for (let index = 1; index <= value.size(); index++) {
		hash = (hash * 33 + string.byte(value, index)[0]) % 4294967296;
	}
	return hash;
}

/**
 * @description Which shard a primary key's row lives in.
 */
export function shardOf(primaryKey: string, shards: number): number {
	return hashString(primaryKey) % shards;
}
