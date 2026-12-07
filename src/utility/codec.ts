import { HttpService as http } from "@rbxts/services";
import type { Maybe } from "../types/utility";
import { copyBuffer, fromBase64, isBuffer, toBase64 } from "./bytes";
import { isArray, isNumber, isObject, isString } from "./t-isA";

const typeField = "__type";
const valueField = "value";

/**
 * @description Converts a value into plain JSON-safe data for storage. Roblox types become tagged tables:
 * `Vector3.new(1, 2, 3)` is stored as `{ __type = "Vector3", value = { 1, 2, 3 } }`.
 */
export function encodeValue(value: unknown, keepBuffers: boolean = false): unknown {
	switch (typeOf(value)) {
		case "buffer": {
			const bytes = <buffer>value;
			return keepBuffers ? copyBuffer(bytes) : { [typeField]: "buffer", [valueField]: toBase64(bytes) };
		}
		case "Vector3": {
			const vector = <Vector3>value;
			return { [typeField]: "Vector3", [valueField]: [vector.X, vector.Y, vector.Z] };
		}
		case "Vector2": {
			const vector = <Vector2>value;
			return { [typeField]: "Vector2", [valueField]: [vector.X, vector.Y] };
		}
		case "Color3": {
			const color = <Color3>value;
			return { [typeField]: "Color3", [valueField]: [color.R, color.G, color.B] };
		}
		case "CFrame": {
			const components = (<CFrame>value).GetComponents();
			return { [typeField]: "CFrame", [valueField]: [...components] };
		}
		case "table": {
			const encoded: Record<string | number, unknown> = {};
			for (const [key, child] of pairs(<object>value)) encoded[<string>key] = encodeValue(child, keepBuffers);
			return encoded;
		}
		default:
			return value;
	}
}

/**
 * @description Reverses `encodeValue`, rebuilding Roblox types from their tagged tables.
 */
export function decodeValue(value: unknown): unknown {
	if (isBuffer(value)) return copyBuffer(value);
	if (!isObject(value)) return value;
	const record = <Record<string, unknown>>value;
	const tag = record[typeField];
	const components = record[valueField];
	if (tag === "buffer" && isString(components)) return fromBase64(components) ?? buffer.create(0);
	if (isString(tag) && isArray(components)) {
		const c = <number[]>components;
		switch (tag) {
			case "Vector3":
				return new Vector3(c[0], c[1], c[2]);
			case "Vector2":
				return new Vector2(c[0], c[1]);
			case "Color3":
				return new Color3(c[0], c[1], c[2]);
			case "CFrame":
				return new CFrame(c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7], c[8], c[9], c[10], c[11]);
		}
	}
	const decoded: Record<string | number, unknown> = {};
	for (const [key, child] of pairs(record)) decoded[key] = decodeValue(child);
	return decoded;
}

/**
 * @description Encodes `value` as JSON text. Roblox types are tagged first, so they survive a round trip.
 */
export function toJSON(value: unknown): string {
	return http.JSONEncode(encodeValue(value));
}

/**
 * @description Parses JSON text. Returns `undefined` when the text isn't valid JSON.
 */
export function fromJSON(text: string): Maybe<unknown> {
	const [success, result] = pcall(() => http.JSONDecode(text));
	return success ? decodeValue(result) : undefined;
}

/**
 * @description Rounds half away from zero, like MySQL does when a decimal goes into an INT column.
 */
export function roundHalfAwayFromZero(value: number): number {
	return value >= 0 ? math.floor(value + 0.5) : -math.floor(-value + 0.5);
}

export function isRobloxValue(value: unknown): boolean {
	const kind = typeOf(value);
	return kind === "Vector3" || kind === "Vector2" || kind === "Color3" || kind === "CFrame";
}

export function isNumberLike(value: unknown): boolean {
	return isNumber(value) || (isString(value) && tonumber(value) !== undefined);
}
