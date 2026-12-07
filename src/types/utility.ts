/* eslint-disable @typescript-eslint/no-empty-object-type */

/** A value that may be `undefined`. */
export type Maybe<T> = T | undefined;

/** The union of every element in a readonly array, e.g. `ArrayUnionViewable<typeof dataTypes>`. */
export type ArrayUnionViewable<T extends readonly unknown[]> = T[number];

export type EnumObject<T extends string | number = string | number> = Record<string, T> & Record<T, string>;

export type If<Value extends boolean, TrueResult, FalseResult = undefined> = Value extends true
	? TrueResult
	: Value extends false
		? FalseResult
		: TrueResult | FalseResult;

export type DeepReadonly<T> = T extends (infer R)[]
	? DeepReadonlyArray<R>
	: T extends Callback
		? T
		: T extends object
			? DeepReadonlyObject<T>
			: T;

export interface DeepReadonlyArray<T> extends ReadonlyArray<DeepReadonly<T>> {}

export type DeepReadonlyObject<T> = {
	readonly [P in keyof T]: DeepReadonly<T[P]>;
};

export type DeepWritable<T> = T extends (infer R)[]
	? DeepWritableArray<R>
	: T extends Callback
		? T
		: T extends object
			? DeepWritableObject<T>
			: T;

export interface DeepWritableArray<T> extends Array<DeepWritable<T>> {}

export type DeepWritableObject<T> = {
	-readonly [P in keyof T]: DeepWritable<T[P]>;
};

export type RequiredKeys<T> = {
	[K in keyof T]-?: {} extends Pick<T, K> ? never : K;
}[keyof T];

export type OptionalKeys<T> = {
	[K in keyof T]-?: {} extends Pick<T, K> ? K : never;
}[keyof T];

export type DeepPartial<T> = {
	[P in keyof T]?: T[P] extends (infer U)[] ? DeepPartial<U>[] : T[P] extends object ? DeepPartial<T[P]> : T[P];
};

/** A value, or a promise of that value. */
export type Awaitable<T> = T | Promise<T>;

/** The union of every value in an object type. */
export type ValueOf<T> = T[keyof T];

/** The keys of `T` that are strings. */
export type StringKeys<T> = Extract<keyof T, string>;

/** The keys of `T` whose values are assignable to `V`. */
export type KeysOfType<T, V> = {
	[K in keyof T]-?: T[K] extends V ? K : never;
}[keyof T];

/** An array with at least one element. */
export type NonEmptyArray<T> = [T, ...T[]];

/** Flattens an intersection into a single object type, for readable hovers. */
export type Expand<T> = T extends infer O ? { [K in keyof O]: O[K] } : never;

/** Makes the keys `K` of `T` required. */
export type WithRequired<T, K extends keyof T> = Expand<T & { [P in K]-?: T[P] }>;
