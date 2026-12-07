import { isNull } from "./t-isA";

/**
 * Removes whitespace from both ends of `text`
 */
export function trim(text: string): string {
	return <string>text.match("^%s*(.-)%s*$")[0];
}

/**
 * Checks if `text` contains `search`, as plain text
 */
export function stringHas(text: string, search: string, startAt?: number): boolean {
	return !isNull(text.find(search, startAt, true)[0]);
}

/**
 * Checks a string is equal to '""'
 */
export function isEmptyString(text: string): boolean {
	return text === "";
}

/**
 * Escapes every Lua pattern character in `text` so it matches literally
 */
export function escapePattern(text: string): string {
	return text.gsub("[%^%$%(%)%%%.%[%]%*%+%-%?]", "%%%0")[0];
}

/**
 * Pads `text` with spaces to `width` characters. `alignRight` puts the spaces first.
 */
export function pad(text: string, width: number, alignRight: boolean = false): string {
	const padding = string.rep(" ", math.max(0, width - textWidth(text)));
	return alignRight ? padding + text : text + padding;
}

/**
 * The number of characters in `text`, counting each UTF-8 character once
 */
export function textWidth(text: string): number {
	const [length] = utf8.len(text);
	return length !== false && length !== undefined ? length : text.size();
}

/**
 * Cuts `text` to `width` characters, ending in "..." when it was longer
 */
export function truncate(text: string, width: number): string {
	if (textWidth(text) <= width) return text;
	if (width <= 3) return text.sub(1, width);
	const cut = utf8.offset(text, width - 2);
	return (cut !== undefined ? text.sub(1, cut - 1) : text.sub(1, width - 3)) + "...";
}

/**
 * Takes a word and makes it singular or plural: `plural(1, "row")` is "1 row", `plural(2, "row")` is "2 rows"
 */
export function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}
