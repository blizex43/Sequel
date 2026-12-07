import { Parser } from "../sql/parser";
import type { Expression, QueryResult, SqlParameters, Statement } from "../types/sequel-types";
import type { Maybe } from "../types/utility";
import { isObject, isString } from "../utility/t-isA";

/** Anything that can run a statement: a `Sequel` database or an open transaction. */
export interface QueryRunner {
	execute(statement: Statement, parameters?: SqlParameters): Promise<QueryResult>;
}

const rawTag = "__sequelRaw";

/** A piece of SQL used as-is inside a builder, e.g. `raw("coins + 10")`. */
export interface RawSql {
	readonly [rawTag]: true;
	readonly expression: Expression;
}

/**
 * @description Marks SQL text to be used as an expression instead of a value: `update({ coins: raw("coins * 2") })`.
 * `?` placeholders in the text are filled from `parameters`.
 */
export function raw(text: string, parameters?: SqlParameters | unknown): RawSql {
	const expression = Parser.parseExpression(text);
	return {
		[rawTag]: true,
		expression: parameters !== undefined ? bindParameters(expression, normalizeParameters(parameters)) : expression,
	};
}

export function isRaw(value: unknown): value is RawSql {
	return isObject(value) && (<Record<string, unknown>>value)[rawTag] === true;
}

/**
 * @description Accepts parameters forgivingly: an array, a record of named values, or one value on its own.
 */
export function normalizeParameters(parameters: unknown): Maybe<SqlParameters> {
	if (parameters === undefined) return undefined;
	if (typeIs(parameters, "table") && !isRaw(parameters)) return <SqlParameters>parameters;
	return [parameters];
}

/** Replaces placeholders with literal values, so an expression no longer needs parameters to run. */
export function bindParameters(expression: Expression, parameters: Maybe<SqlParameters>): Expression {
	if (parameters === undefined) return expression;
	const bind = (node: Expression): Expression => {
		switch (node.kind) {
			case "parameter": {
				const value =
					node.name !== undefined
						? (<Record<string, unknown>>parameters)[node.name]
						: (<unknown[]>parameters)[node.index ?? 0];
				return toExpression(value);
			}
			case "binary":
				return { ...node, left: bind(node.left), right: bind(node.right) };
			case "unary":
				return { ...node, operand: bind(node.operand) };
			case "call":
				return { ...node, args: node.args.map(bind) };
			case "in":
				return { ...node, target: bind(node.target), list: node.list.map(bind) };
			case "between":
				return { ...node, target: bind(node.target), low: bind(node.low), high: bind(node.high) };
			case "null-check":
				return { ...node, target: bind(node.target) };
			case "like":
				return { ...node, target: bind(node.target), pattern: bind(node.pattern) };
			default:
				return node;
		}
	};
	return bind(expression);
}

/** A value as an expression: raw SQL stays as written, anything else becomes a literal. */
export function toExpression(value: unknown): Expression {
	if (isRaw(value)) return value.expression;
	return { kind: "literal", value };
}

/** A column reference, or a parsed expression when the text isn't a plain name (e.g. `"COUNT(*)"`). */
export function toColumnExpression(column: string): Expression {
	if (column.match("^[%a_][%w_]*$")[0] !== undefined) return { kind: "column", name: column };
	if (column.match("^`.*`$")[0] !== undefined) return { kind: "column", name: column.sub(2, -2) };
	return Parser.parseExpression(column);
}

const operatorAliases: Record<string, string> = {
	"=": "=",
	"==": "=",
	eq: "=",
	is: "IS",
	"!=": "!=",
	"~=": "!=",
	"<>": "!=",
	ne: "!=",
	neq: "!=",
	"is not": "IS NOT",
	"<": "<",
	lt: "<",
	"<=": "<=",
	lte: "<=",
	">": ">",
	gt: ">",
	">=": ">=",
	gte: ">=",
	like: "LIKE",
	"not like": "NOT LIKE",
	in: "IN",
	"not in": "NOT IN",
	between: "BETWEEN",
	"not between": "NOT BETWEEN",
};

/** Reads an operator forgivingly: any case, Luau's `~=` and `==`, and words like `"gte"` or `"not in"`. */
export function resolveOperator(operator: unknown): Maybe<string> {
	if (!isString(operator)) return undefined;
	return operatorAliases[operator.lower().gsub("^%s+", "")[0].gsub("%s+$", "")[0].gsub("%s+", " ")[0]];
}

function toList(value: unknown): Expression[] {
	if (isRaw(value)) return [value.expression];
	if (typeIs(value, "table")) return (<defined[]>value).map(toExpression);
	return [toExpression(value)];
}

/** Builds a comparison from a column, operator and value, the way every `where` method does. */
export function comparison(column: string, operator: string, value: unknown): Expression {
	const target = toColumnExpression(column);
	switch (operator) {
		case "IS":
		case "=":
			return value === undefined
				? { kind: "null-check", target, negated: false }
				: { kind: "binary", operator: "=", left: target, right: toExpression(value) };
		case "IS NOT":
		case "!=":
			return value === undefined
				? { kind: "null-check", target, negated: true }
				: { kind: "binary", operator: "!=", left: target, right: toExpression(value) };
		case "<":
		case "<=":
		case ">":
		case ">=":
			return { kind: "binary", operator, left: target, right: toExpression(value) };
		case "LIKE":
		case "NOT LIKE":
			return { kind: "like", target, pattern: toExpression(value), negated: operator === "NOT LIKE" };
		case "IN":
		case "NOT IN": {
			const list = toList(value);
			// An empty IN list matches nothing (NOT IN matches everything), rather than being a syntax error.
			if (list.size() === 0) return { kind: "literal", value: operator === "NOT IN" };
			return { kind: "in", target, list, negated: operator === "NOT IN" };
		}
		case "BETWEEN":
		case "NOT BETWEEN": {
			const bounds = <unknown[]>(typeIs(value, "table") ? value : [value, value]);
			return {
				kind: "between",
				target,
				low: toExpression(bounds[0]),
				high: toExpression(bounds[1]),
				negated: operator === "NOT BETWEEN",
			};
		}
	}
	return { kind: "binary", operator: "=", left: target, right: toExpression(value) };
}
