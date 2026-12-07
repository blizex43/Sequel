import { HttpService as http } from "@rbxts/services";
import { aggregateFunctions } from "../enums";
import type { Expression, Row, SqlParameters } from "../types/sequel-types";
import type { Maybe } from "../types/utility";
import { fromBase64, fromHex, isBuffer, toBase64, toBuffer, toHex } from "../utility/bytes";
import { roundHalfAwayFromZero, toJSON } from "../utility/codec";
import { sequelError } from "../utility/errors";
import { escapePattern, trim } from "../utility/strings";
import { isNumber, isString } from "../utility/t-isA";
import { compareValues, displayValue, toNumber, truthy, valueEquals } from "../utility/values";

export interface EvaluationContext {
	row?: Row;
	/** The rows of the current group, for aggregate functions. */
	group?: Row[];
	parameters?: SqlParameters;
	/** The row an INSERT tried to add, for `VALUES(column)` in ON DUPLICATE KEY UPDATE. */
	values?: Row;
}

const aggregateSet = new Set<string>(aggregateFunctions);
const likePatterns = new Map<string, string>();

/**
 * @description Turns a SQL LIKE pattern into an anchored Lua pattern: `%` is any run of characters, `_` is one.
 * Results are cached, since the same pattern usually runs against many rows.
 */
function likeToPattern(pattern: string): string {
	const cached = likePatterns.get(pattern);
	if (cached !== undefined) return cached;
	const parts = ["^"];
	let index = 1;
	const length = pattern.size();
	while (index <= length) {
		const character = pattern.sub(index, index);
		if (character === "\\" && index < length) {
			parts.push(escapePattern(pattern.sub(index + 1, index + 1)));
			index += 2;
			continue;
		}
		parts.push(character === "%" ? ".-" : character === "_" ? "." : escapePattern(character));
		index++;
	}
	parts.push("$");
	const converted = parts.join("").lower();
	if (likePatterns.size() > 512) likePatterns.clear();
	likePatterns.set(pattern, converted);
	return converted;
}

/**
 * @description Checks `text` against a LIKE pattern, ignoring case the way MySQL's default collation does.
 */
export function likeMatch(text: string, pattern: string): boolean {
	return text.lower().match(likeToPattern(pattern))[0] !== undefined;
}

/**
 * @description Checks if an expression contains COUNT, SUM, AVG, MIN or MAX.
 */
export function containsAggregate(expression: Expression): boolean {
	switch (expression.kind) {
		case "call":
			return aggregateSet.has(expression.name) || expression.args.some(containsAggregate);
		case "binary":
			return containsAggregate(expression.left) || containsAggregate(expression.right);
		case "unary":
			return containsAggregate(expression.operand);
		case "in":
			return containsAggregate(expression.target) || expression.list.some(containsAggregate);
		case "between":
			return (
				containsAggregate(expression.target) ||
				containsAggregate(expression.low) ||
				containsAggregate(expression.high)
			);
		case "null-check":
			return containsAggregate(expression.target);
		case "like":
			return containsAggregate(expression.target) || containsAggregate(expression.pattern);
		default:
			return false;
	}
}

/**
 * @description Calls `callback` for every column an expression reads.
 */
export function forEachColumn(expression: Maybe<Expression>, callback: (name: string) => void): void {
	if (expression === undefined) return;
	switch (expression.kind) {
		case "column":
			callback(expression.name);
			break;
		case "call":
			if (expression.name !== "VALUES") for (const argument of expression.args) forEachColumn(argument, callback);
			break;
		case "binary":
			forEachColumn(expression.left, callback);
			forEachColumn(expression.right, callback);
			break;
		case "unary":
			forEachColumn(expression.operand, callback);
			break;
		case "in":
			forEachColumn(expression.target, callback);
			for (const item of expression.list) forEachColumn(item, callback);
			break;
		case "between":
			forEachColumn(expression.target, callback);
			forEachColumn(expression.low, callback);
			forEachColumn(expression.high, callback);
			break;
		case "null-check":
			forEachColumn(expression.target, callback);
			break;
		case "like":
			forEachColumn(expression.target, callback);
			forEachColumn(expression.pattern, callback);
			break;
	}
}

function resolveParameter(expression: { index?: number; name?: string }, parameters: Maybe<SqlParameters>): unknown {
	if (parameters === undefined)
		throw sequelError("ER_PARAMETER_MISSING", "The query has placeholders but no parameters were given.");
	if (expression.name !== undefined) {
		const record = <Record<string, unknown>>parameters;
		const value = record[expression.name];
		if (value === undefined && !(expression.name in record))
			throw sequelError("ER_PARAMETER_MISSING", `No value was given for ':${expression.name}'.`);
		return value;
	}
	return (<unknown[]>parameters)[expression.index ?? 0];
}

function arithmetic(operator: string, left: unknown, right: unknown): unknown {
	if (left === undefined || right === undefined) return undefined;
	const leftType = typeOf(left);
	const rightType = typeOf(right);
	// Vectors support + and - with each other, and * and / with numbers.
	if (leftType === "Vector3" || leftType === "Vector2" || rightType === "Vector3" || rightType === "Vector2") {
		const a = <Vector3>left;
		const b = <Vector3>right;
		switch (operator) {
			case "+":
				return a.add(b);
			case "-":
				return a.sub(b);
			case "*":
				return isNumber(left) ? b.mul(left) : a.mul(<number>right);
			case "/":
				return a.div(<number>right);
		}
		return undefined;
	}
	const a = toNumber(left);
	const b = toNumber(right);
	if (a === undefined || b === undefined) return undefined;
	switch (operator) {
		case "+":
			return a + b;
		case "-":
			return a - b;
		case "*":
			return a * b;
		case "/":
			return b === 0 ? undefined : a / b;
		case "%":
			return b === 0 ? undefined : math.fmod(a, b);
	}
	return undefined;
}

function aggregate(
	name: string,
	expression: Expression[],
	distinct: Maybe<boolean>,
	context: EvaluationContext,
): unknown {
	const group = context.group ?? (context.row ? [context.row] : []);
	const argument = expression[0];
	if (name === "COUNT" && (argument === undefined || argument.kind === "star")) return group.size();
	if (argument === undefined) throw sequelError("ER_WRONG_ARGUMENTS", `${name}() needs an argument.`);

	const values: defined[] = [];
	const seen = distinct ? new Set<unknown>() : undefined;
	for (const row of group) {
		const value = evaluate(argument, { row, parameters: context.parameters });
		if (value === undefined) continue;
		if (seen) {
			const identity = isString(value) || isNumber(value) ? value : displayValue(value);
			if (seen.has(identity)) continue;
			seen.add(identity);
		}
		values.push(<defined>value);
	}

	switch (name) {
		case "COUNT":
			return values.size();
		case "SUM":
		case "AVG": {
			if (values.size() === 0) return undefined;
			let total = 0;
			for (const value of values) total += toNumber(value) ?? 0;
			return name === "SUM" ? total : total / values.size();
		}
		case "MIN":
		case "MAX": {
			let best: unknown;
			for (const value of values) {
				if (best === undefined) best = value;
				else if (name === "MIN" ? compareValues(value, best) < 0 : compareValues(value, best) > 0) best = value;
			}
			return best;
		}
	}
	return undefined;
}

function callFunction(name: string, args: Expression[], context: EvaluationContext): unknown {
	if (name === "VALUES") {
		const argument = args[0];
		if (argument === undefined || argument.kind !== "column")
			throw sequelError("ER_WRONG_ARGUMENTS", "VALUES() takes a column name.");
		return context.values?.[argument.name];
	}
	if (name === "IF") {
		return truthy(evaluate(args[0], context)) === true ? evaluate(args[1], context) : evaluate(args[2], context);
	}
	if (name === "COALESCE" || name === "IFNULL") {
		for (const argument of args) {
			const value = evaluate(argument, context);
			if (value !== undefined) return value;
		}
		return undefined;
	}

	const values: unknown[] = [];
	for (let index = 0; index < args.size(); index++) values[index] = evaluate(args[index], context);
	const first = values[0];
	switch (name) {
		case "LOWER":
			return first === undefined ? undefined : displayValue(first).lower();
		case "UPPER":
			return first === undefined ? undefined : displayValue(first).upper();
		case "LENGTH":
		case "OCTET_LENGTH":
			if (first === undefined) return undefined;
			return isBuffer(first) ? buffer.len(first) : displayValue(first).size();
		case "HEX": {
			if (first === undefined) return undefined;
			if (isBuffer(first)) return toHex(first);
			if (isNumber(first)) return string.format("%X", math.floor(first));
			return toHex(buffer.fromstring(displayValue(first)));
		}
		case "UNHEX":
			return first === undefined ? undefined : fromHex(displayValue(first));
		case "TO_BASE64":
			return first === undefined
				? undefined
				: toBase64(toBuffer(first) ?? buffer.fromstring(displayValue(first)));
		case "FROM_BASE64":
			return first === undefined ? undefined : fromBase64(displayValue(first));
		case "BINARY":
			return first === undefined ? undefined : (toBuffer(first) ?? buffer.fromstring(displayValue(first)));
		case "TO_STRING":
			return first === undefined ? undefined : isBuffer(first) ? buffer.tostring(first) : displayValue(first);
		case "CHAR_LENGTH": {
			if (first === undefined) return undefined;
			const text = displayValue(first);
			const [length] = utf8.len(text);
			return length !== false && length !== undefined ? length : text.size();
		}
		case "CONCAT": {
			const parts: string[] = [];
			for (const value of values) {
				if (value === undefined) return undefined;
				parts.push(displayValue(value));
			}
			return parts.join("");
		}
		case "SUBSTRING": {
			if (first === undefined) return undefined;
			const text = displayValue(first);
			const start = toNumber(values[1]) ?? 1;
			const length = toNumber(values[2]);
			const from = start < 0 ? text.size() + start + 1 : start;
			return length === undefined ? text.sub(from) : text.sub(from, from + length - 1);
		}
		case "TRIM":
			return first === undefined ? undefined : trim(displayValue(first));
		case "REPLACE": {
			if (first === undefined || values[1] === undefined || values[2] === undefined) return undefined;
			return displayValue(first).gsub(
				escapePattern(displayValue(values[1])),
				displayValue(values[2]).gsub("%%", "%%%%")[0],
			)[0];
		}
		case "ABS":
			return first === undefined ? undefined : math.abs(toNumber(first) ?? 0);
		case "ROUND": {
			const value = toNumber(first);
			if (value === undefined) return undefined;
			const factor = 10 ** (toNumber(values[1]) ?? 0);
			return roundHalfAwayFromZero(value * factor) / factor;
		}
		case "FLOOR":
			return first === undefined ? undefined : math.floor(toNumber(first) ?? 0);
		case "CEIL":
		case "CEILING":
			return first === undefined ? undefined : math.ceil(toNumber(first) ?? 0);
		case "MOD":
			return arithmetic("%", first, values[1]);
		case "POW": {
			const base = toNumber(first);
			const exponent = toNumber(values[1]);
			return base === undefined || exponent === undefined ? undefined : base ** exponent;
		}
		case "SQRT": {
			const value = toNumber(first);
			return value === undefined || value < 0 ? undefined : math.sqrt(value);
		}
		case "GREATEST":
		case "LEAST": {
			let best: unknown;
			for (const value of values) {
				if (value === undefined) return undefined;
				if (
					best === undefined ||
					(name === "GREATEST" ? compareValues(value, best) > 0 : compareValues(value, best) < 0)
				)
					best = value;
			}
			return best;
		}
		case "NULLIF":
			return valueEquals(first, values[1]) ? undefined : first;
		case "NOW":
		case "UNIX_TIMESTAMP":
			return os.time();
		case "VECTOR3":
			return new Vector3(toNumber(first) ?? 0, toNumber(values[1]) ?? 0, toNumber(values[2]) ?? 0);
		case "VECTOR2":
			return new Vector2(toNumber(first) ?? 0, toNumber(values[1]) ?? 0);
		case "COLOR3":
			return new Color3(toNumber(first) ?? 0, toNumber(values[1]) ?? 0, toNumber(values[2]) ?? 0);
		case "COLOR3RGB":
			return Color3.fromRGB(toNumber(first) ?? 0, toNumber(values[1]) ?? 0, toNumber(values[2]) ?? 0);
		case "CFRAME": {
			const n: number[] = [];
			for (let index = 0; index < 12; index++) n.push(toNumber(values[index]) ?? 0);
			if (values[3] === undefined) return new CFrame(n[0], n[1], n[2]);
			return new CFrame(n[0], n[1], n[2], n[3], n[4], n[5], n[6], n[7], n[8], n[9], n[10], n[11]);
		}
		case "MAGNITUDE": {
			const kind = typeOf(first);
			return kind === "Vector3" || kind === "Vector2" ? (<Vector3>first).Magnitude : undefined;
		}
		case "JSON": {
			return first === undefined ? undefined : isString(first) ? http.JSONDecode(first) : toJSON(first);
		}
	}
	throw sequelError("ER_SP_DOES_NOT_EXIST", `FUNCTION ${name} does not exist`);
}

/**
 * @description Evaluates an expression against a row. `undefined` is SQL NULL, and comparisons with NULL are
 * unknown (`undefined`), as in SQL's three-valued logic.
 */
export function evaluate(expression: Expression, context: EvaluationContext): unknown {
	switch (expression.kind) {
		case "literal":
			return expression.value;
		case "column":
			return context.row?.[expression.name];
		case "parameter":
			return resolveParameter(expression, context.parameters);
		case "binary": {
			const operator = expression.operator;
			if (operator === "AND") {
				const left = truthy(evaluate(expression.left, context));
				if (left === false) return false;
				const right = truthy(evaluate(expression.right, context));
				if (right === false) return false;
				return left === undefined || right === undefined ? undefined : true;
			}
			if (operator === "OR") {
				const left = truthy(evaluate(expression.left, context));
				if (left === true) return true;
				const right = truthy(evaluate(expression.right, context));
				if (right === true) return true;
				return left === undefined || right === undefined ? undefined : false;
			}
			const left = evaluate(expression.left, context);
			const right = evaluate(expression.right, context);
			switch (operator) {
				case "=":
					return left === undefined || right === undefined ? undefined : valueEquals(left, right);
				case "!=":
				case "<>":
					return left === undefined || right === undefined ? undefined : !valueEquals(left, right);
				case "<":
					return left === undefined || right === undefined ? undefined : compareValues(left, right) < 0;
				case "<=":
					return left === undefined || right === undefined ? undefined : compareValues(left, right) <= 0;
				case ">":
					return left === undefined || right === undefined ? undefined : compareValues(left, right) > 0;
				case ">=":
					return left === undefined || right === undefined ? undefined : compareValues(left, right) >= 0;
			}
			return arithmetic(operator, left, right);
		}
		case "unary": {
			const value = evaluate(expression.operand, context);
			if (expression.operator === "NOT") {
				const truth = truthy(value);
				return truth === undefined ? undefined : !truth;
			}
			if (value === undefined) return undefined;
			const kind = typeOf(value);
			if (kind === "Vector3" || kind === "Vector2") return (<Vector3>value).mul(-1);
			const number = toNumber(value);
			return number === undefined ? undefined : -number;
		}
		case "call":
			return aggregateSet.has(expression.name)
				? aggregate(expression.name, expression.args, expression.distinct, context)
				: callFunction(expression.name, expression.args, context);
		case "in": {
			const target = evaluate(expression.target, context);
			if (target === undefined) return undefined;
			let sawNull = false;
			for (const item of expression.list) {
				const value = evaluate(item, context);
				if (value === undefined) sawNull = true;
				else if (valueEquals(target, value)) return !expression.negated;
			}
			return sawNull ? undefined : expression.negated;
		}
		case "between": {
			const target = evaluate(expression.target, context);
			const low = evaluate(expression.low, context);
			const high = evaluate(expression.high, context);
			if (target === undefined || low === undefined || high === undefined) return undefined;
			const inside = compareValues(target, low) >= 0 && compareValues(target, high) <= 0;
			return inside !== expression.negated;
		}
		case "null-check":
			return (evaluate(expression.target, context) === undefined) !== expression.negated;
		case "like": {
			const target = evaluate(expression.target, context);
			const pattern = evaluate(expression.pattern, context);
			if (target === undefined || pattern === undefined) return undefined;
			return likeMatch(displayValue(target), displayValue(pattern)) !== expression.negated;
		}
		case "star":
			throw sequelError("ER_PARSE_ERROR", "'*' can only be used in a SELECT list or COUNT(*)");
	}
}

/**
 * @description Checks if a WHERE or HAVING condition is true for a row. NULL (unknown) counts as false.
 */
export function matches(expression: Maybe<Expression>, context: EvaluationContext): boolean {
	return expression === undefined || truthy(evaluate(expression, context)) === true;
}
