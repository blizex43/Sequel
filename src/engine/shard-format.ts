import type { StorageFormat } from "../enums";
import type { Maybe } from "../types/utility";
import { fromBase64, isBuffer, toBase64 } from "../utility/bytes";
import { sequelError } from "../utility/errors";
import { isArray, isNumber, isObject, isString } from "../utility/t-isA";
import type { EncodedRow, ShardRows } from "./storage";

/*
 * How a shard is saved. Every format decodes to the same ShardRows, so the rest of Sequel never sees the difference,
 * and a shard in any format can be read whatever the table's current format is.
 *
 * JSON     { _1 = { userId = 1, coins = 5 }, ... }                    (row keys always start with "_")
 * COMPACT  { format = "compact", columns = { "coins", "userId" }, rows = { _1 = { 0, 5, 1 }, ... } }
 *          Each row is { nullMask, ...values present in column order }. nullMask is 0 when no value is missing,
 *          a number with bit i set when column i is missing (52 columns or fewer), or a list of missing positions.
 * PACKED   a buffer: "SQL" + version, the column names, then each row's key and values as tagged bytes, and an
 *          Adler-32 checksum. Adapters without buffer support get { format = "packed", data = "<base64>" }.
 */

const packedVersion = 1;
const maskBits = 52;

enum Tag {
	Nil,
	False,
	True,
	Integer,
	Float,
	String,
	Buffer,
	Vector3,
	Vector2,
	Color3,
	CFrame,
	Table,
	TaggedBuffer,
}

/** Column names across every row, sorted so the same rows always encode the same way. */
function collectColumns(rows: ShardRows): string[] {
	const seen = new Set<string>();
	const columns: string[] = [];
	for (const [, row] of pairs(rows)) {
		for (const [name] of pairs(row)) {
			if (seen.has(<string>name)) continue;
			seen.add(<string>name);
			columns.push(<string>name);
		}
	}
	columns.sort();
	return columns;
}

// COMPACT

function encodeCompact(rows: ShardRows): object {
	const columns = collectColumns(rows);
	const count = columns.size();
	const encoded: Record<string, defined[]> = {};
	for (const [key, row] of pairs(rows)) {
		const values: defined[] = [0];
		let mask = 0;
		let missing: Maybe<number[]>;
		for (let index = 0; index < count; index++) {
			const value = row[columns[index]];
			if (value !== undefined) {
				values.push(<defined>value);
			} else if (count <= maskBits) {
				mask += 2 ** index;
			} else {
				missing ??= [];
				missing.push(index + 1);
			}
		}
		values[0] = missing ?? mask;
		encoded[<string>key] = values;
	}
	return { format: "compact", columns, rows: encoded };
}

function decodeCompact(stored: Record<string, unknown>): ShardRows {
	const columns = isArray(stored.columns) ? <string[]>stored.columns : [];
	const encoded = isObject(stored.rows) ? <Record<string, unknown[]>>stored.rows : {};
	const count = columns.size();
	const rows: ShardRows = {};
	for (const [key, values] of pairs(encoded)) {
		const header = values[0];
		const missing = isArray(header) ? new Set(<number[]>header) : undefined;
		const mask = isNumber(header) ? header : 0;
		const row: EncodedRow = {};
		let position = 1;
		for (let index = 0; index < count; index++) {
			const absent = missing ? missing.has(index + 1) : math.floor(mask / 2 ** index) % 2 === 1;
			if (absent) continue;
			row[columns[index]] = values[position];
			position++;
		}
		rows[<string>key] = row;
	}
	return rows;
}

// PACKED

class Writer {
	private data = buffer.create(256);
	private offset = 0;

	private reserve(bytes: number): void {
		const capacity = buffer.len(this.data);
		if (this.offset + bytes <= capacity) return;
		let size = capacity * 2;
		while (size < this.offset + bytes) size *= 2;
		const grown = buffer.create(size);
		buffer.copy(grown, 0, this.data, 0, this.offset);
		this.data = grown;
	}

	public u8(value: number): void {
		this.reserve(1);
		buffer.writeu8(this.data, this.offset, value);
		this.offset += 1;
	}

	public u32(value: number): void {
		this.reserve(4);
		buffer.writeu32(this.data, this.offset, value);
		this.offset += 4;
	}

	public f32(value: number): void {
		this.reserve(4);
		buffer.writef32(this.data, this.offset, value);
		this.offset += 4;
	}

	public f64(value: number): void {
		this.reserve(8);
		buffer.writef64(this.data, this.offset, value);
		this.offset += 8;
	}

	/** Unsigned LEB128, exact up to 2^53. */
	public varint(value: number): void {
		while (value >= 128) {
			this.u8((value % 128) + 128);
			value = math.floor(value / 128);
		}
		this.u8(value);
	}

	public text(value: string): void {
		const length = value.size();
		this.varint(length);
		this.reserve(length);
		buffer.writestring(this.data, this.offset, value);
		this.offset += length;
	}

	public bytes(value: buffer): void {
		const length = buffer.len(value);
		this.varint(length);
		this.reserve(length);
		buffer.copy(this.data, this.offset, value, 0, length);
		this.offset += length;
	}

	public finish(): buffer {
		this.u32(adler32(this.data, this.offset));
		const result = buffer.create(this.offset);
		buffer.copy(result, 0, this.data, 0, this.offset);
		return result;
	}
}

class Reader {
	private offset = 0;
	constructor(
		private readonly data: buffer,
		private readonly limit: number,
	) {}

	private check(bytes: number): void {
		if (this.offset + bytes > this.limit) throw corrupt("it ends early");
	}

	public u8(): number {
		this.check(1);
		const value = buffer.readu8(this.data, this.offset);
		this.offset += 1;
		return value;
	}

	public f32(): number {
		this.check(4);
		const value = buffer.readf32(this.data, this.offset);
		this.offset += 4;
		return value;
	}

	public f64(): number {
		this.check(8);
		const value = buffer.readf64(this.data, this.offset);
		this.offset += 8;
		return value;
	}

	public varint(): number {
		let value = 0;
		let scale = 1;
		while (true) {
			const byte = this.u8();
			value += (byte % 128) * scale;
			if (byte < 128) return value;
			scale *= 128;
			if (scale > 2 ** 56) throw corrupt("a number is too long");
		}
	}

	public text(): string {
		const length = this.varint();
		this.check(length);
		const value = buffer.readstring(this.data, this.offset, length);
		this.offset += length;
		return value;
	}

	public bytes(): buffer {
		const length = this.varint();
		this.check(length);
		const value = buffer.create(length);
		buffer.copy(value, 0, this.data, this.offset, length);
		this.offset += length;
		return value;
	}

	public done(): boolean {
		return this.offset === this.limit;
	}
}

function corrupt(reason: string) {
	return sequelError("ER_CORRUPT_SHARD", `A packed shard couldn't be read: ${reason}`);
}

function adler32(data: buffer, length: number): number {
	let a = 1;
	let b = 0;
	for (let index = 0; index < length; index++) {
		a = (a + buffer.readu8(data, index)) % 65521;
		b = (b + a) % 65521;
	}
	return b * 65536 + a;
}

const maxSafeInteger = 2 ** 51;

function writeValue(writer: Writer, value: unknown): void {
	if (value === undefined) return writer.u8(Tag.Nil);
	if (value === false) return writer.u8(Tag.False);
	if (value === true) return writer.u8(Tag.True);
	if (isNumber(value)) {
		if (value % 1 === 0 && math.abs(value) < maxSafeInteger) {
			writer.u8(Tag.Integer);
			writer.varint(value >= 0 ? value * 2 : -value * 2 - 1);
		} else {
			writer.u8(Tag.Float);
			writer.f64(value);
		}
		return;
	}
	if (isString(value)) {
		writer.u8(Tag.String);
		return writer.text(value);
	}
	if (isBuffer(value)) {
		writer.u8(Tag.Buffer);
		return writer.bytes(value);
	}
	if (isObject(value)) {
		const record = <Record<string, unknown>>value;
		const kind = record.__type;
		const components = record.value;
		// Roblox values are f32 inside the engine, so f32 keeps them exactly.
		if (isString(kind) && isArray(components)) {
			const numbers = <number[]>components;
			const sizes: Record<string, [Tag, number]> = {
				Vector3: [Tag.Vector3, 3],
				Vector2: [Tag.Vector2, 2],
				Color3: [Tag.Color3, 3],
				CFrame: [Tag.CFrame, 12],
			};
			const known = sizes[kind];
			if (known && numbers.size() === known[1] && numbers.every((number) => isNumber(number))) {
				writer.u8(known[0]);
				for (const number of numbers) writer.f32(number);
				return;
			}
		}
		if (kind === "buffer" && isString(components)) {
			const bytes = fromBase64(components);
			if (bytes) {
				writer.u8(Tag.TaggedBuffer);
				return writer.bytes(bytes);
			}
		}
		let count = 0;
		for (const [key] of pairs(record)) if (key !== undefined) count++;
		writer.u8(Tag.Table);
		writer.varint(count);
		for (const [key, child] of pairs(record)) {
			writeValue(writer, key);
			writeValue(writer, child);
		}
		return;
	}
	throw sequelError("ER_WRONG_ARGUMENTS", `A ${typeOf(value)} can't be stored in a packed shard`);
}

function readComponents(reader: Reader, kind: string, count: number): object {
	const numbers: number[] = [];
	for (let index = 0; index < count; index++) numbers.push(reader.f32());
	return { __type: kind, value: numbers };
}

function readValue(reader: Reader, keepBuffers: boolean, depth: number): unknown {
	const tag = reader.u8();
	switch (tag) {
		case Tag.Nil:
			return undefined;
		case Tag.False:
			return false;
		case Tag.True:
			return true;
		case Tag.Integer: {
			const zigzag = reader.varint();
			return zigzag % 2 === 0 ? zigzag / 2 : -(zigzag + 1) / 2;
		}
		case Tag.Float:
			return reader.f64();
		case Tag.String:
			return reader.text();
		case Tag.Buffer: {
			const bytes = reader.bytes();
			return keepBuffers ? bytes : { __type: "buffer", value: toBase64(bytes) };
		}
		case Tag.TaggedBuffer:
			return { __type: "buffer", value: toBase64(reader.bytes()) };
		case Tag.Vector3:
			return readComponents(reader, "Vector3", 3);
		case Tag.Vector2:
			return readComponents(reader, "Vector2", 2);
		case Tag.Color3:
			return readComponents(reader, "Color3", 3);
		case Tag.CFrame:
			return readComponents(reader, "CFrame", 12);
		case Tag.Table: {
			if (depth > 64) throw corrupt("tables are nested too deeply");
			const count = reader.varint();
			const result: Record<string | number, unknown> = {};
			for (let index = 0; index < count; index++) {
				const key = readValue(reader, keepBuffers, depth + 1);
				const child = readValue(reader, keepBuffers, depth + 1);
				if (isString(key) || isNumber(key)) result[key] = child;
			}
			return result;
		}
	}
	throw corrupt(`unknown value tag ${tag}`);
}

function encodePacked(rows: ShardRows): buffer {
	const writer = new Writer();
	writer.u8(83); // S
	writer.u8(81); // Q
	writer.u8(76); // L
	writer.u8(packedVersion);
	const columns = collectColumns(rows);
	writer.varint(columns.size());
	for (const column of columns) writer.text(column);
	let count = 0;
	for (const [key] of pairs(rows)) if (key !== undefined) count++;
	writer.varint(count);
	for (const [key, row] of pairs(rows)) {
		writer.text(<string>key);
		for (const column of columns) writeValue(writer, row[column]);
	}
	return writer.finish();
}

function decodePacked(data: buffer, keepBuffers: boolean): ShardRows {
	const length = buffer.len(data);
	if (length < 8) throw corrupt("it's too short");
	if (buffer.readstring(data, 0, 3) !== "SQL") throw corrupt("it doesn't start with the Sequel header");
	const body = length - 4;
	if (buffer.readu32(data, body) !== adler32(data, body)) throw corrupt("the checksum doesn't match");
	const reader = new Reader(data, body);
	reader.u8();
	reader.u8();
	reader.u8();
	const version = reader.u8();
	if (version > packedVersion) throw corrupt(`it was written by a newer Sequel (format ${version})`);
	const columnCount = reader.varint();
	const columns: string[] = [];
	for (let index = 0; index < columnCount; index++) columns.push(reader.text());
	const rowCount = reader.varint();
	const rows: ShardRows = {};
	for (let index = 0; index < rowCount; index++) {
		const key = reader.text();
		const row: EncodedRow = {};
		for (const column of columns) {
			const value = readValue(reader, keepBuffers, 0);
			if (value !== undefined) row[column] = value;
		}
		rows[key] = row;
	}
	if (!reader.done()) throw corrupt("there are bytes after the last row");
	return rows;
}

// Entry points

/** Turns rows into what's saved for `format`. */
export function encodeShard(rows: ShardRows, format: StorageFormat, supportsBuffers: boolean): unknown {
	switch (format) {
		case "COMPACT":
			return encodeCompact(rows);
		case "PACKED": {
			const packed = encodePacked(rows);
			return supportsBuffers ? packed : { format: "packed", data: toBase64(packed) };
		}
		default:
			return rows;
	}
}

/** Reads a saved shard in any format. */
export function decodeShard(stored: unknown, supportsBuffers: boolean): ShardRows {
	if (stored === undefined) return {};
	if (isBuffer(stored)) return decodePacked(stored, supportsBuffers);
	if (!isObject(stored)) throw corrupt(`expected a table or buffer, got a ${typeOf(stored)}`);
	const record = <Record<string, unknown>>stored;
	const format = record.format;
	if (format === "compact") return decodeCompact(record);
	if (format === "packed" && isString(record.data)) {
		const data = fromBase64(record.data);
		if (!data) throw corrupt("its base64 text is invalid");
		return decodePacked(data, supportsBuffers);
	}
	return <ShardRows>stored;
}

/** Which format a saved shard is in. */
export function detectFormat(stored: unknown): StorageFormat {
	if (isBuffer(stored)) return "PACKED";
	if (isObject(stored)) {
		const format = (<Record<string, unknown>>stored).format;
		if (format === "compact") return "COMPACT";
		if (format === "packed") return "PACKED";
	}
	return "JSON";
}
