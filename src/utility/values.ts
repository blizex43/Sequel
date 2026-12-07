import type { Maybe } from "../types/utility";
import { buffersEqual, compareBuffers, isBuffer, toBuffer, toHex } from "./bytes";
import { isRobloxValue, toJSON } from "./codec";
import { isBoolean, isNumber, isObject, isString } from "./t-isA";

/**
 * @description SQL truthiness with three-valued logic: `undefined` (NULL) stays unknown, numbers are true unless 0,
 * and strings are read as numbers the way MySQL does.
 */
export function truthy(value: unknown): Maybe<boolean> {
	if (value === undefined) return undefined;
	if (isBoolean(value)) return value;
	if (isNumber(value)) return value !== 0;
	if (isString(value)) return (tonumber(value) ?? 0) !== 0;
	return true;
}

/**
 * @description Converts a value to a number if possible: numbers stay, numeric strings parse, booleans are 1 or 0.
 */
export function toNumber(value: unknown): Maybe<number> {
	if (isNumber(value)) return value;
	if (isBoolean(value)) return value ? 1 : 0;
	if (isString(value)) return tonumber(value);
	return undefined;
}

/**
 * @description Compares two SQL values. `undefined` (NULL) sorts first, numbers compare numerically
 * (numeric strings too), strings compare case-insensitively first, then exactly.
 * @returns -1 when `a` sorts first, 1 when `b` does, 0 when they're equal
 */
export function compareValues(a: unknown, b: unknown): number {
	if (a === b) return 0;
	if (a === undefined) return -1;
	if (b === undefined) return 1;
	if (isBuffer(a) || isBuffer(b)) {
		const bytesA = toBuffer(a);
		const bytesB = toBuffer(b);
		if (bytesA && bytesB) return compareBuffers(bytesA, bytesB);
	}
	const numberA = isNumber(a) || isBoolean(a) ? toNumber(a) : isNumber(b) ? toNumber(a) : undefined;
	const numberB = isNumber(b) || isBoolean(b) ? toNumber(b) : isNumber(a) ? toNumber(b) : undefined;
	if (numberA !== undefined && numberB !== undefined) return numberA < numberB ? -1 : numberA > numberB ? 1 : 0;
	const textA = displayValue(a);
	const textB = displayValue(b);
	const lowerA = textA.lower();
	const lowerB = textB.lower();
	if (lowerA !== lowerB) return lowerA < lowerB ? -1 : 1;
	return textA < textB ? -1 : textA > textB ? 1 : 0;
}

/**
 * @description SQL equality. Numbers equal numeric strings (`1 = '1'`), and Roblox values compare by value.
 * Strings compare exactly (case-sensitive), so primary keys behave predictably.
 */
export function valueEquals(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (a === undefined || b === undefined) return false;
	if (isBuffer(a) || isBuffer(b)) {
		// Binary compares by bytes, and a string compares against its bytes, like MySQL.
		const bytesA = toBuffer(a);
		const bytesB = toBuffer(b);
		return bytesA !== undefined && bytesB !== undefined && buffersEqual(bytesA, bytesB);
	}
	if (isNumber(a) || isNumber(b) || isBoolean(a) || isBoolean(b)) {
		const numberA = toNumber(a);
		const numberB = toNumber(b);
		return numberA !== undefined && numberA === numberB;
	}
	if (isObject(a) && isObject(b)) return toJSON(a) === toJSON(b);
	return false;
}

/**
 * @description Turns a value into display text: `NULL` for undefined, `Vector3(1, 2, 3)` for Roblox types and JSON for tables.
 */
export function displayValue(value: unknown, nullText: string = "NULL"): string {
	if (value === undefined) return nullText;
	if (isString(value)) return value;
	if (isBoolean(value)) return value ? "true" : "false";
	if (isNumber(value)) return formatNumber(value);
	if (isRobloxValue(value)) return `${typeOf(value)}(${tostring(value)})`;
	if (isBuffer(value)) return `0x${toHex(value)}`;
	if (isObject(value)) {
		const [success, encoded] = pcall(() => toJSON(value));
		return success ? encoded : tostring(value);
	}
	return tostring(value);
}

/**
 * @description Prints whole numbers without a decimal point and keeps up to 14 significant digits otherwise.
 */
export function formatNumber(value: number): string {
	if (value !== value) return "NaN";
	if (value === math.huge) return "inf";
	if (value === -math.huge) return "-inf";
	if (value % 1 === 0 && math.abs(value) < 1e15) return string.format("%d", value);
	return string.format("%.14g", value);
}
