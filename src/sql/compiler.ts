import { reservedWords } from "../enums";
import type {
	AlterAction,
	ColumnDefinition,
	Expression,
	OrderTerm,
	SelectColumn,
	Statement,
	TableSchema,
	TemplateReference,
} from "../types/sequel-types";
import { inferColumns } from "../engine/template";
import { toHex } from "../utility/bytes";
import { decodeValue, toJSON } from "../utility/codec";
import { formatNumber } from "../utility/values";
import { isBoolean, isNumber, isObject, isString } from "../utility/t-isA";

const reservedSet = new Set<string>(reservedWords);

// Higher binds tighter. Used to add parentheses only where they're needed.
const precedence: Record<string, number> = {
	OR: 1,
	AND: 2,
	NOT: 3,
	"=": 4,
	"!=": 4,
	"<>": 4,
	"<": 4,
	"<=": 4,
	">": 4,
	">=": 4,
	"+": 5,
	"-": 5,
	"*": 6,
	"/": 6,
	"%": 6,
};

/**
 * @description Quotes a table or column name with backticks when it needs them (reserved words, spaces, symbols).
 */
export function quoteIdentifier(name: string): string {
	if (name.match("^[%a_][%w_]*$")[0] !== undefined && !reservedSet.has(name.upper())) return name;
	return "`" + name.gsub("`", "``")[0] + "`";
}

/**
 * @description Writes a value as a SQL literal: `'text'`, `42`, `TRUE`, `NULL`, `VECTOR3(1, 2, 3)` or `'{"json":1}'`.
 */
export function compileValue(value: unknown): string {
	if (value === undefined) return "NULL";
	if (isString(value)) return quoteString(value);
	if (isNumber(value)) return formatNumber(value);
	if (isBoolean(value)) return value ? "TRUE" : "FALSE";
	switch (typeOf(value)) {
		case "Vector3": {
			const vector = <Vector3>value;
			return `VECTOR3(${formatNumber(vector.X)}, ${formatNumber(vector.Y)}, ${formatNumber(vector.Z)})`;
		}
		case "Vector2": {
			const vector = <Vector2>value;
			return `VECTOR2(${formatNumber(vector.X)}, ${formatNumber(vector.Y)})`;
		}
		case "Color3": {
			const color = <Color3>value;
			return `COLOR3(${formatNumber(color.R)}, ${formatNumber(color.G)}, ${formatNumber(color.B)})`;
		}
		case "CFrame": {
			const components = (<CFrame>value).GetComponents();
			return `CFRAME(${components.map((component) => formatNumber(component)).join(", ")})`;
		}
		case "buffer":
			return `X'${toHex(<buffer>value)}'`;
	}
	if (isObject(value)) return quoteString(toJSON(value));
	return quoteString(tostring(value));
}

function quoteString(text: string): string {
	return "'" + text.gsub("\\", "\\\\")[0].gsub("'", "''")[0].gsub("\n", "\\n")[0] + "'";
}

function expressionPrecedence(expression: Expression): number {
	switch (expression.kind) {
		case "binary":
			return precedence[expression.operator];
		case "unary":
			return expression.operator === "NOT" ? 3 : 7;
		case "in":
		case "between":
		case "null-check":
		case "like":
			return 4;
		default:
			return 8;
	}
}

function wrap(expression: Expression, parentPrecedence: number, rightSide: boolean = false): string {
	const text = compileExpression(expression);
	const own = expressionPrecedence(expression);
	return own < parentPrecedence || (rightSide && own === parentPrecedence && own >= 4) ? `(${text})` : text;
}

/**
 * @description Writes an expression as SQL text.
 */
export function compileExpression(expression: Expression): string {
	switch (expression.kind) {
		case "literal":
			return compileValue(expression.value);
		case "column":
			return expression.table !== undefined
				? `${quoteIdentifier(expression.table)}.${quoteIdentifier(expression.name)}`
				: quoteIdentifier(expression.name);
		case "parameter":
			return expression.name !== undefined ? `:${expression.name}` : "?";
		case "star":
			return "*";
		case "binary": {
			const own = precedence[expression.operator];
			return `${wrap(expression.left, own)} ${expression.operator} ${wrap(expression.right, own, true)}`;
		}
		case "unary":
			return expression.operator === "NOT"
				? `NOT ${wrap(expression.operand, 3)}`
				: `-${wrap(expression.operand, 7)}`;
		case "call":
			return `${expression.name}(${expression.distinct ? "DISTINCT " : ""}${expression.args
				.map((argument) => compileExpression(argument))
				.join(", ")})`;
		case "in":
			return `${wrap(expression.target, 5)}${expression.negated ? " NOT" : ""} IN (${expression.list
				.map((item) => compileExpression(item))
				.join(", ")})`;
		case "between":
			return `${wrap(expression.target, 5)}${expression.negated ? " NOT" : ""} BETWEEN ${wrap(expression.low, 5)} AND ${wrap(expression.high, 5)}`;
		case "null-check":
			return `${wrap(expression.target, 5)} IS ${expression.negated ? "NOT " : ""}NULL`;
		case "like":
			return `${wrap(expression.target, 5)}${expression.negated ? " NOT" : ""} LIKE ${wrap(expression.pattern, 5)}`;
	}
}

function compileSelectColumn(column: SelectColumn): string {
	const text = compileExpression(column.expression);
	return column.alias !== undefined ? `${text} AS ${quoteIdentifier(column.alias)}` : text;
}

function compileOrderBy(terms: OrderTerm[]): string {
	if (terms.size() === 0) return "";
	return ` ORDER BY ${terms.map((term) => `${compileExpression(term.expression)}${term.direction === "DESC" ? " DESC" : ""}`).join(", ")}`;
}

function compileLimit(limit?: Expression, offset?: Expression): string {
	if (limit === undefined) return "";
	return ` LIMIT ${compileExpression(limit)}${offset !== undefined ? ` OFFSET ${compileExpression(offset)}` : ""}`;
}

/**
 * @description Writes a column definition: `` `name` VARCHAR(32) NOT NULL DEFAULT 'x' ``.
 */
export function compileColumnDefinition(column: ColumnDefinition, inlinePrimaryKey: boolean = true): string {
	const parts = [
		quoteIdentifier(column.name),
		column.length !== undefined ? `${column.type}(${column.length})` : column.type,
	];
	if (column.notNull && !column.primaryKey) parts.push("NOT NULL");
	if (column.autoIncrement) parts.push("AUTO_INCREMENT");
	if (column.unique) parts.push("UNIQUE");
	if (column.defaultExpression !== undefined) {
		parts.push(`DEFAULT ${compileExpression(column.defaultExpression)}`);
	} else if (column.defaultValue !== undefined) {
		parts.push(`DEFAULT ${compileValue(decodeValue(column.defaultValue))}`);
	}
	if (column.primaryKey && inlinePrimaryKey) parts.push("PRIMARY KEY");
	return parts.join(" ");
}

/**
 * @description Writes the CREATE TABLE statement that rebuilds `schema`, the way `SHOW CREATE TABLE` does.
 */
export function compileCreateTable(schema: TableSchema): string {
	const lines: string[] = [];
	for (const column of schema.columns) if (!column.hidden) lines.push(`  ${compileColumnDefinition(column, false)}`);
	const primaryKey = schema.columns.find((column) => column.name === schema.primaryKey);
	if (primaryKey && !primaryKey.hidden) lines.push(`  PRIMARY KEY (${quoteIdentifier(primaryKey.name)})`);
	return `CREATE TABLE ${quoteIdentifier(schema.name)} (\n${lines.join(",\n")}\n) SHARDS=${schema.shards} STORAGE=${schema.storage ?? "JSON"}${schema.sessionLock ? " SESSION_LOCK" : ""}`;
}

function compileAlterAction(action: AlterAction): string {
	switch (action.action) {
		case "ADD":
			return `ADD COLUMN ${compileColumnDefinition(action.column)}`;
		case "DROP":
			return `DROP COLUMN ${quoteIdentifier(action.column)}`;
		case "MODIFY":
			return `MODIFY COLUMN ${compileColumnDefinition(action.column)}`;
		case "RENAME_COLUMN":
			return `RENAME COLUMN ${quoteIdentifier(action.from)} TO ${quoteIdentifier(action.to)}`;
		case "RENAME_TABLE":
			return `RENAME TO ${quoteIdentifier(action.to)}`;
		case "SESSION_LOCK":
			return `SESSION_LOCK = ${action.enabled ? "ON" : "OFF"}`;
		case "STORAGE":
			return `STORAGE = ${action.format}`;
		case "ADD_LIKE":
			if (action.template.value !== undefined)
				return inferColumns(action.template.value)
					.columns.map((column) => `ADD COLUMN ${compileColumnDefinition(column)}`)
					.join(", ");
			return `ADD COLUMNS LIKE ${compileTemplateReference(action.template)}`;
	}
}

function compileTemplateReference(reference: TemplateReference): string {
	if (reference.parameter !== undefined) return compileExpression(reference.parameter);
	return quoteIdentifier(reference.name ?? "");
}

/**
 * @description Writes a statement as SQL text. Builders use this for `toSQL()`.
 */
export function compileStatement(statement: Statement): string {
	switch (statement.kind) {
		case "SELECT": {
			let text = `SELECT ${statement.distinct ? "DISTINCT " : ""}${statement.columns.map(compileSelectColumn).join(", ")}`;
			if (statement.table !== undefined) text += ` FROM ${quoteIdentifier(statement.table)}`;
			if (statement.where) text += ` WHERE ${compileExpression(statement.where)}`;
			if (statement.groupBy.size() > 0)
				text += ` GROUP BY ${statement.groupBy.map((expression) => compileExpression(expression)).join(", ")}`;
			if (statement.having) text += ` HAVING ${compileExpression(statement.having)}`;
			return text + compileOrderBy(statement.orderBy) + compileLimit(statement.limit, statement.offset);
		}
		case "INSERT": {
			let text = `INSERT ${statement.ignore ? "IGNORE " : ""}INTO ${quoteIdentifier(statement.table)}`;
			if (statement.columns) text += ` (${statement.columns.map(quoteIdentifier).join(", ")})`;
			text += ` VALUES ${statement.rows
				.map((values) => `(${values.map((value) => compileExpression(value)).join(", ")})`)
				.join(", ")}`;
			if (statement.onDuplicate)
				text += ` ON DUPLICATE KEY UPDATE ${statement.onDuplicate
					.map(
						(assignment) =>
							`${quoteIdentifier(assignment.column)} = ${compileExpression(assignment.value)}`,
					)
					.join(", ")}`;
			return text;
		}
		case "UPDATE": {
			let text = `UPDATE ${quoteIdentifier(statement.table)} SET ${statement.assignments
				.map((assignment) => `${quoteIdentifier(assignment.column)} = ${compileExpression(assignment.value)}`)
				.join(", ")}`;
			if (statement.where) text += ` WHERE ${compileExpression(statement.where)}`;
			return text + compileOrderBy(statement.orderBy) + compileLimit(statement.limit);
		}
		case "DELETE": {
			let text = `DELETE FROM ${quoteIdentifier(statement.table)}`;
			if (statement.where) text += ` WHERE ${compileExpression(statement.where)}`;
			return text + compileOrderBy(statement.orderBy) + compileLimit(statement.limit);
		}
		case "CREATE_TABLE": {
			// A template given as data is written out as its columns; a named one stays `LIKE name`.
			const like = statement.like;
			const columns =
				like?.value !== undefined
					? [
							...statement.columns,
							...inferColumns(like.value).columns.filter(
								(column) => !statement.columns.some((own) => own.name.lower() === column.name.lower()),
							),
						]
					: statement.columns;
			const lines = columns.map((column) => `  ${compileColumnDefinition(column)}`);
			if (statement.primaryKey !== undefined)
				lines.push(`  PRIMARY KEY (${quoteIdentifier(statement.primaryKey)})`);
			for (const key of statement.uniqueKeys) lines.push(`  UNIQUE KEY (${quoteIdentifier(key)})`);
			const head = `CREATE TABLE ${statement.ifNotExists ? "IF NOT EXISTS " : ""}${quoteIdentifier(statement.table)}`;
			const shards = `${statement.shards !== undefined ? ` SHARDS=${statement.shards}` : ""}${statement.storage !== undefined ? ` STORAGE=${statement.storage}` : ""}${statement.sessionLock ? " SESSION_LOCK" : ""}`;
			if (like !== undefined && like.value === undefined)
				return `${head} LIKE ${compileTemplateReference(like)}${lines.size() > 0 ? ` (\n${lines.join(",\n")}\n)` : ""}${shards}`;
			return `${head} (\n${lines.join(",\n")}\n)${shards}`;
		}
		case "DROP_TABLE":
			return `DROP TABLE ${statement.ifExists ? "IF EXISTS " : ""}${quoteIdentifier(statement.table)}`;
		case "TRUNCATE":
			return `TRUNCATE TABLE ${quoteIdentifier(statement.table)}`;
		case "ALTER_TABLE":
			return `ALTER TABLE ${quoteIdentifier(statement.table)} ${statement.actions.map(compileAlterAction).join(", ")}`;
		case "SHOW_TABLES":
			return statement.like !== undefined ? `SHOW TABLES LIKE ${quoteString(statement.like)}` : "SHOW TABLES";
		case "DESCRIBE":
			return `DESCRIBE ${quoteIdentifier(statement.table)}`;
		case "SHOW_CREATE_TABLE":
			return `SHOW CREATE TABLE ${quoteIdentifier(statement.table)}`;
		case "BEGIN":
			return "BEGIN";
		case "COMMIT":
			return "COMMIT";
		case "ROLLBACK":
			return "ROLLBACK";
		case "LOCK": {
			const wait = statement.wait !== undefined ? ` WAIT ${compileExpression(statement.wait)}` : "";
			return `LOCK ${quoteIdentifier(statement.table)} KEY ${compileExpression(statement.key)}${wait}`;
		}
		case "UNLOCK":
			if (statement.table === undefined || statement.key === undefined) return "UNLOCK ALL";
			return `UNLOCK ${quoteIdentifier(statement.table)} KEY ${compileExpression(statement.key)}`;
		case "IMPORT": {
			const target = statement.exportName !== undefined ? quoteIdentifier(statement.exportName) : "*";
			const alias =
				statement.exportName === undefined || statement.alias !== statement.exportName
					? ` AS ${quoteIdentifier(statement.alias)}`
					: "";
			const source =
				statement.path !== undefined
					? quoteString(statement.path)
					: statement.parameter
						? compileExpression(statement.parameter)
						: "''";
			return `IMPORT ${target}${alias} FROM ${source}`;
		}
	}
}
