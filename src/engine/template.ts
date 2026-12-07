import Object from "@rbxts/object-utils";
import type { DataType } from "../enums";
import type { ColumnDefinition } from "../types/sequel-types";
import type { Maybe } from "../types/utility";
import { encodeValue } from "../utility/codec";
import { sequelError } from "../utility/errors";
import { isInteger, isModuleScript, isObject, isString } from "../utility/t-isA";

export interface InferredTemplate {
	columns: ColumnDefinition[];
	/** Keys that couldn't become columns (functions, Instances...), with why. */
	skipped: string[];
}

/**
 * @description The column type for a template value, and the default it stores.
 * Whole numbers are INT, other numbers NUMBER, strings TEXT, tables JSON, and Roblox values keep their type.
 */
export function inferType(value: unknown): Maybe<[DataType, unknown]> {
	switch (typeOf(value)) {
		case "number":
			return [isInteger(value) ? "INT" : "NUMBER", value];
		case "string":
			return ["TEXT", value];
		case "boolean":
			return ["BOOLEAN", value];
		case "Vector3":
			return ["VECTOR3", value];
		case "Vector2":
			return ["VECTOR2", value];
		case "Color3":
			return ["COLOR3", value];
		case "CFrame":
			return ["CFRAME", value];
		case "DateTime":
			return ["DATETIME", (<DateTime>value).UnixTimestamp];
		case "buffer":
			return ["BLOB", value];
		case "table":
			return ["JSON", value];
	}
	return undefined;
}

/**
 * @description Turns a data template into columns: one per key, typed from its value, with the value as the
 * column's DEFAULT. Keys are sorted so every server builds the same schema.
 *
 * ```ts
 * inferColumns({ coins: 0, level: 1, spawn: new Vector3(0, 5, 0), inventory: [] });
 * // coins INT DEFAULT 0, inventory JSON DEFAULT '[]', level INT DEFAULT 1, spawn VECTOR3 DEFAULT VECTOR3(0, 5, 0)
 * ```
 */
export function inferColumns(template: object): InferredTemplate {
	const keys: string[] = [];
	const skipped: string[] = [];
	for (const [key] of pairs(template)) {
		if (isString(key)) keys.push(key);
		else skipped.push(`Key ${tostring(key)} isn't a string, so it can't be a column`);
	}
	keys.sort();

	const columns: ColumnDefinition[] = [];
	const record = <Record<string, unknown>>template;
	for (const key of keys) {
		const value = record[key];
		const inferred = inferType(value);
		if (!inferred) {
			skipped.push(`Key '${key}' holds a ${typeOf(value)}, which can't be stored`);
			continue;
		}
		const [dataType, defaultValue] = inferred;
		columns.push({
			name: key,
			type: dataType,
			primaryKey: false,
			autoIncrement: false,
			notNull: false,
			unique: false,
			defaultValue: encodeValue(defaultValue),
		});
	}
	return { columns, skipped };
}

/**
 * @description Finds an Instance from a path like `"ReplicatedStorage/Shared/PlayerData"`. `.` works as the
 * separator too when the path has no `/`. The first part may be a service name or a child of `game`.
 */
export function findInstance(path: string): Instance {
	const separator = path.find("/", 1, true)[0] !== undefined ? "/" : ".";
	const parts = path.split(separator).filter((part) => part !== "");
	if (parts[0]?.lower() === "game") parts.remove(0);
	if (parts.size() === 0) throw sequelError("ER_WRONG_ARGUMENTS", `'${path}' isn't a valid module path`);

	const [isService, service] = pcall(() => game.GetService(<keyof Services>parts[0]));
	let current: Maybe<Instance> = isService && typeIs(service, "Instance") ? service : game.FindFirstChild(parts[0]);
	if (!current) throw sequelError("ER_WRONG_ARGUMENTS", `Couldn't find '${parts[0]}' while importing '${path}'`);
	for (let index = 1; index < parts.size(); index++) {
		const part = parts[index];
		const child: Maybe<Instance> = current.FindFirstChild(part) ?? current.WaitForChild(part, 5);
		if (!child)
			throw sequelError(
				"ER_WRONG_ARGUMENTS",
				`Couldn't find '${part}' in '${current.GetFullName()}' while importing '${path}'`,
			);
		current = child;
	}
	return current;
}

/**
 * @description Reads a template from a ModuleScript, a module path, or a table. `exportName` picks one export
 * (`IMPORT playerData FROM ...`); without it the whole module is the template (`IMPORT * AS ...`).
 */
export function loadTemplate(source: unknown, exportName: Maybe<string>, label: string): object {
	let value = isString(source) ? findInstance(source) : source;
	if (typeIs(value, "Instance")) {
		if (!isModuleScript(value))
			throw sequelError("ER_WRONG_ARGUMENTS", `'${value.GetFullName()}' isn't a ModuleScript`);
		value = require(value);
	}

	if (exportName !== undefined) {
		if (!isObject(value))
			throw sequelError("ER_WRONG_ARGUMENTS", `${label} doesn't export anything named '${exportName}'`);
		const record = <Record<string, unknown>>value;
		let picked = record[exportName];
		if (picked === undefined) {
			const lower = exportName.lower();
			for (const [key, child] of pairs(record)) if (isString(key) && key.lower() === lower) picked = child;
		}
		if (picked === undefined)
			throw sequelError(
				"ER_WRONG_ARGUMENTS",
				`${label} has no export named '${exportName}'. Use IMPORT * AS ${exportName} to use the whole module.`,
			);
		value = picked;
	} else if (isObject(value)) {
		// A roblox-ts `export default` module is { default = data }: use the data.
		const record = <Record<string, unknown>>value;
		const keys = Object.keys(record);
		if (keys.size() === 1 && keys[0] === "default" && isObject(record.default)) value = record.default;
	}

	if (!isObject(value)) throw sequelError("ER_WRONG_ARGUMENTS", `${label} isn't a table, so it can't be a template`);
	return value;
}
