import { errorCodes, type ErrorCode } from "../enums";

/**
 * @description Formats a Sequel error the way MySQL reports one: `[Sequel] ER_DUP_ENTRY (1062): Duplicate entry '1' for key 'PRIMARY'`.
 * Throw the result: Sequel errors are strings so Luau code can print and match them.
 */
export function sequelError(code: ErrorCode, message: string): string {
	return `[Sequel] ${code} (${errorCodes[code]}): ${message}`;
}

/** Checks if `value` is an error thrown by Sequel. */
export function isSequelError(value: unknown): value is string {
	return typeIs(value, "string") && value.find("[Sequel]", 1, true)[0] !== undefined;
}

/** Checks if `value` is a Sequel error with the code `code`. */
export function isSequelErrorCode(value: unknown, code: ErrorCode): boolean {
	return isSequelError(value) && value.find(`] ${code} `, 1, true)[0] !== undefined;
}
