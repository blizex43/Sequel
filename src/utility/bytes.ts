import type { Maybe } from "../types/utility";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const encodeTable = buffer.create(64);
const decodeTable = new Map<number, number>();
for (let index = 0; index < 64; index++) {
	const code = string.byte(alphabet, index + 1)[0];
	buffer.writeu8(encodeTable, index, code);
	decodeTable.set(code, index);
}
const padding = string.byte("=")[0];

const hexDigits: string[] = [];
for (let value = 0; value < 256; value++) hexDigits[value] = string.format("%02X", value);

export function isBuffer(value: unknown): value is buffer {
	return typeIs(value, "buffer");
}

/** A new buffer with the same bytes, so callers can't change stored data through a shared reference. */
export function copyBuffer(source: buffer): buffer {
	const length = buffer.len(source);
	const copy = buffer.create(length);
	buffer.copy(copy, 0, source, 0, length);
	return copy;
}

export function buffersEqual(a: buffer, b: buffer): boolean {
	return buffer.len(a) === buffer.len(b) && buffer.tostring(a) === buffer.tostring(b);
}

/** Byte-wise order, like MySQL compares BINARY values. */
export function compareBuffers(a: buffer, b: buffer): number {
	const textA = buffer.tostring(a);
	const textB = buffer.tostring(b);
	return textA < textB ? -1 : textA > textB ? 1 : 0;
}

/** Uppercase hex, two digits per byte. `limit` stops after that many bytes. */
export function toHex(source: buffer, limit?: number): string {
	const length = limit !== undefined ? math.min(limit, buffer.len(source)) : buffer.len(source);
	const parts = table.create<string>(length);
	for (let index = 0; index < length; index++) parts[index] = hexDigits[buffer.readu8(source, index)];
	return parts.join("");
}

/** Reads hex text (spaces ignored, odd length padded with a leading 0). Returns `undefined` for non-hex text. */
export function fromHex(text: string): Maybe<buffer> {
	let digits = text.gsub("%s", "")[0];
	if (digits.find("[^%x]")[0] !== undefined) return undefined;
	if (digits.size() % 2 === 1) digits = "0" + digits;
	const length = digits.size() / 2;
	const result = buffer.create(length);
	for (let index = 0; index < length; index++)
		buffer.writeu8(result, index, tonumber(digits.sub(index * 2 + 1, index * 2 + 2), 16)!);
	return result;
}

export function toBase64(source: buffer): string {
	const length = buffer.len(source);
	const output = buffer.create(math.ceil(length / 3) * 4);
	let write = 0;
	for (let read = 0; read < length; read += 3) {
		const remaining = length - read;
		const first = buffer.readu8(source, read);
		const second = remaining > 1 ? buffer.readu8(source, read + 1) : 0;
		const third = remaining > 2 ? buffer.readu8(source, read + 2) : 0;
		const chunk = bit32.bor(bit32.lshift(first, 16), bit32.lshift(second, 8), third);
		buffer.writeu8(output, write, buffer.readu8(encodeTable, bit32.extract(chunk, 18, 6)));
		buffer.writeu8(output, write + 1, buffer.readu8(encodeTable, bit32.extract(chunk, 12, 6)));
		buffer.writeu8(
			output,
			write + 2,
			remaining > 1 ? buffer.readu8(encodeTable, bit32.extract(chunk, 6, 6)) : padding,
		);
		buffer.writeu8(
			output,
			write + 3,
			remaining > 2 ? buffer.readu8(encodeTable, bit32.extract(chunk, 0, 6)) : padding,
		);
		write += 4;
	}
	return buffer.tostring(output);
}

/** Reads base64 (padding optional, whitespace ignored). Returns `undefined` for invalid text. */
export function fromBase64(text: string): Maybe<buffer> {
	const clean = text.gsub("[%s=]", "")[0];
	const length = clean.size();
	if (length % 4 === 1) return undefined;
	const output = buffer.create(math.floor((length * 3) / 4));
	let write = 0;
	let chunk = 0;
	let bits = 0;
	for (let index = 1; index <= length; index++) {
		const value = decodeTable.get(string.byte(clean, index)[0]);
		if (value === undefined) return undefined;
		chunk = bit32.bor(bit32.lshift(chunk, 6), value);
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			buffer.writeu8(output, write, bit32.band(bit32.rshift(chunk, bits), 0xff));
			write++;
		}
	}
	return output;
}

/** Strings become their bytes; buffers stay. Anything else is `undefined`. */
export function toBuffer(value: unknown): Maybe<buffer> {
	if (isBuffer(value)) return value;
	if (typeIs(value, "string")) return buffer.fromstring(value);
	return undefined;
}
