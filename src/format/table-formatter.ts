import { formatStyles, type FormatStyle } from "../enums";
import type { FormatOptions, QueryResult, Row } from "../types/sequel-types";
import type { Maybe } from "../types/utility";
import { pad, plural, textWidth, truncate } from "../utility/strings";
import { isNumber, isString } from "../utility/t-isA";
import { formatElapsed } from "../utility/time";
import { isBuffer, toHex } from "../utility/bytes";
import { displayValue } from "../utility/values";

/** Display text for a cell. Buffers show as hex, reading only the bytes that fit. */
function cellText(value: unknown, nullText: string, maxWidth: number): string {
	if (!isBuffer(value)) return displayValue(value, nullText);
	const fit = math.max(math.floor((maxWidth - 2) / 2), 1);
	return `0x${toHex(value, fit + 1)}`;
}

const styleSet = new Set<string>(formatStyles);

/**
 * @description Reads a style name forgivingly: any case, and aliases like `"md"`, `"\\G"` and `"table"`.
 */
export function resolveStyle(style: unknown): FormatStyle {
	if (!isString(style)) return "mysql";
	const lower = style.lower();
	if (styleSet.has(lower)) return <FormatStyle>lower;
	switch (lower) {
		case "md":
			return "markdown";
		case "\\g":
		case "g":
		case "vert":
			return "vertical";
		case "plain":
		case "simple":
			return "compact";
	}
	return "mysql";
}

/**
 * Builds readable text tables, like the MySQL client prints:
 *
 * ```
 * +----+-------+-------+
 * | id | name  | coins |
 * +----+-------+-------+
 * |  1 | Alice |   250 |
 * +----+-------+-------+
 * 1 row in set (0.01 sec)
 * ```
 *
 * Use `TableFormatter.fromResult(result)` for a query result, or build one by hand. Every setter returns the
 * formatter, so calls chain. `tostring(formatter)` in Luau gives the text too.
 */
export class TableFormatter {
	private columns: string[] = [];
	private readonly rows: Row[] = [];
	private style: FormatStyle = "mysql";
	private maxColumnWidth = 48;
	private nullText = "NULL";
	private footer = true;
	private elapsed: Maybe<number>;
	private summary: Maybe<string>;
	private title: Maybe<string>;

	/** A formatter filled with a query result: its rows for SELECT, or "Query OK, ..." for other statements. */
	public static readonly fromResult = (result: QueryResult<object>, options?: FormatOptions): TableFormatter => {
		const formatter = new TableFormatter().setElapsed(result.elapsed);
		if (result.columns.size() > 0) {
			formatter.setColumns(result.columns).addRows(<Row[]>(<unknown>result.rows));
		} else {
			const warnings = result.warnings.size();
			let summary = `Query OK, ${plural(result.affectedRows, "row")} affected`;
			if (result.matchedRows !== undefined)
				summary += `\nRows matched: ${result.matchedRows}  Changed: ${result.affectedRows}  Warnings: ${warnings}`;
			else if (warnings > 0) summary += `, ${plural(warnings, "warning")}`;
			formatter.setSummary(summary);
		}
		if (options) formatter.applyOptions(options);
		return formatter;
	};

	/** Formats rows. Columns come from `columns`, or else from the rows' keys in sorted order. */
	public static readonly fromRows = (rows: Row[], columns?: string[], options?: FormatOptions): TableFormatter => {
		const formatter = new TableFormatter();
		if (columns) {
			formatter.setColumns(columns);
		} else {
			const seen = new Set<string>();
			const names: string[] = [];
			for (const row of rows)
				for (const [key] of pairs(row))
					if (!seen.has(<string>key)) {
						seen.add(<string>key);
						names.push(<string>key);
					}
			names.sort();
			formatter.setColumns(names);
		}
		formatter.addRows(rows);
		if (options) formatter.applyOptions(options);
		return formatter;
	};

	public applyOptions(options: FormatOptions): this {
		if (options.style !== undefined) this.setStyle(options.style);
		if (options.maxColumnWidth !== undefined) this.setMaxColumnWidth(options.maxColumnWidth);
		if (options.nullText !== undefined) this.setNullText(options.nullText);
		if (options.footer !== undefined) this.showFooter(options.footer);
		return this;
	}

	public setColumns(columns: string[]): this {
		this.columns = [...columns];
		return this;
	}

	public addColumn(name: string): this {
		this.columns.push(name);
		return this;
	}

	public addRow(row: Row): this {
		this.rows.push(row);
		return this;
	}

	public addRows(rows: Row[]): this {
		for (const row of rows) this.rows.push(row);
		return this;
	}

	/** `"mysql"` (boxed, the default), `"markdown"`, `"compact"` (no borders) or `"vertical"` (one block per row, like `\G`). */
	public setStyle(style: FormatStyle | string): this {
		this.style = resolveStyle(style);
		return this;
	}

	/** Longer values are cut and end in "...". */
	public setMaxColumnWidth(width: number): this {
		this.maxColumnWidth = math.max(4, math.floor(width));
		return this;
	}

	public setNullText(text: string): this {
		this.nullText = text;
		return this;
	}

	/** Shows or hides the "N rows in set" line. */
	public showFooter(show: boolean = true): this {
		this.footer = show;
		return this;
	}

	public setElapsed(seconds: number): this {
		this.elapsed = seconds;
		return this;
	}

	/** Text printed instead of a table, like "Query OK, 1 row affected". */
	public setSummary(summary: string): this {
		this.summary = summary;
		return this;
	}

	/** A line printed above the table. */
	public setTitle(title: string): this {
		this.title = title;
		return this;
	}

	public build(): string {
		const lines: string[] = [];
		if (this.title !== undefined) lines.push(this.title);
		if (this.summary !== undefined) {
			lines.push(this.summary + this.timing());
			return lines.join("\n");
		}

		if (this.rows.size() === 0) {
			if (this.style === "markdown" && this.columns.size() > 0) this.buildMarkdown(lines, []);
			if (this.footer) lines.push(`Empty set${this.timing()}`);
			return lines.join("\n");
		}

		const cells = this.rows.map((row) =>
			this.columns.map(
				(column) =>
					truncate(cellText(row[column], this.nullText, this.maxColumnWidth), this.maxColumnWidth).gsub(
						"\n",
						"\\n",
					)[0],
			),
		);
		switch (this.style) {
			case "vertical":
				this.buildVertical(lines, cells);
				break;
			case "markdown":
				this.buildMarkdown(lines, cells);
				break;
			case "compact":
				this.buildCompact(lines, cells);
				break;
			default:
				this.buildBoxed(lines, cells);
		}
		if (this.footer) lines.push(`${plural(this.rows.size(), "row")} in set${this.timing()}`);
		return lines.join("\n");
	}

	/** Prints the table on its own line, so Studio's timestamp doesn't push the top border out of line. */
	public print(): string {
		const text = this.build();
		print(`
${text}`);
		return text;
	}

	public toString(): string {
		return this.build();
	}

	private timing(): string {
		return this.elapsed !== undefined ? ` (${formatElapsed(this.elapsed)} sec)` : "";
	}

	private widths(cells: string[][]): number[] {
		return this.columns.map((column, index) => {
			let width = textWidth(column);
			for (const row of cells) width = math.max(width, textWidth(row[index]));
			return width;
		});
	}

	/** Numbers line up on the right, as in the MySQL client. */
	private rightAligned(): boolean[] {
		return this.columns.map((column) => {
			let sawValue = false;
			for (const row of this.rows) {
				const value = row[column];
				if (value === undefined) continue;
				if (!isNumber(value)) return false;
				sawValue = true;
			}
			return sawValue;
		});
	}

	private buildBoxed(lines: string[], cells: string[][]): void {
		const widths = this.widths(cells);
		const right = this.rightAligned();
		const border = "+" + widths.map((width) => string.rep("-", width + 2)).join("+") + "+";
		lines.push(border);
		lines.push("| " + this.columns.map((column, index) => pad(column, widths[index])).join(" | ") + " |");
		lines.push(border);
		for (const row of cells)
			lines.push("| " + row.map((cell, index) => pad(cell, widths[index], right[index])).join(" | ") + " |");
		lines.push(border);
	}

	private buildMarkdown(lines: string[], cells: string[][]): void {
		const widths = this.widths(cells).map((width) => math.max(width, 3));
		const right = this.rightAligned();
		const escape = (text: string) => text.gsub("|", "\\|")[0];
		lines.push("| " + this.columns.map((column, index) => pad(escape(column), widths[index])).join(" | ") + " |");
		lines.push(
			"| " +
				widths
					.map((width, index) => (right[index] ? string.rep("-", width - 1) + ":" : string.rep("-", width)))
					.join(" | ") +
				" |",
		);
		for (const row of cells)
			lines.push(
				"| " + row.map((cell, index) => pad(escape(cell), widths[index], right[index])).join(" | ") + " |",
			);
	}

	private buildCompact(lines: string[], cells: string[][]): void {
		const widths = this.widths(cells);
		const right = this.rightAligned();
		lines.push(this.columns.map((column, index) => pad(column, widths[index])).join("  "));
		for (const row of cells)
			lines.push(row.map((cell, index) => pad(cell, widths[index], right[index])).join("  "));
	}

	private buildVertical(lines: string[], cells: string[][]): void {
		let labelWidth = 0;
		for (const column of this.columns) labelWidth = math.max(labelWidth, textWidth(column));
		cells.forEach((row, index) => {
			const marker = `${index + 1}. row`;
			lines.push(`${string.rep("*", 27)} ${marker} ${string.rep("*", 27)}`);
			row.forEach((cell, column) => lines.push(`${pad(this.columns[column], labelWidth, true)}: ${cell}`));
		});
	}
}
