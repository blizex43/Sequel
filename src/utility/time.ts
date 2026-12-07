/**
 * @description Seconds since the Unix epoch.
 */
export function now(): number {
	return os.time();
}

/**
 * @description High-resolution seconds for measuring how long something took.
 */
export function clock(): number {
	return os.clock();
}

/**
 * @description Formats elapsed seconds the way the MySQL client does: `0.02`.
 */
export function formatElapsed(seconds: number): string {
	return string.format("%.2f", seconds);
}
