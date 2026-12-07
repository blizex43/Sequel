import type { ArrayUnionViewable } from "./types/utility";

export const dataTypes = <const>[
	"INT",
	"NUMBER",
	"VARCHAR",
	"CHAR",
	"TEXT",
	"BOOLEAN",
	"JSON",
	"DATETIME",
	"VECTOR3",
	"VECTOR2",
	"COLOR3",
	"CFRAME",
	"BLOB",
];

/** Every name the parser accepts for a column type, mapped to the type Sequel stores. */
export const dataTypeAliases: Readonly<Record<string, ArrayUnionViewable<typeof dataTypes>>> = {
	INT: "INT",
	INTEGER: "INT",
	TINYINT: "INT",
	SMALLINT: "INT",
	MEDIUMINT: "INT",
	BIGINT: "INT",
	NUMBER: "NUMBER",
	FLOAT: "NUMBER",
	DOUBLE: "NUMBER",
	DECIMAL: "NUMBER",
	NUMERIC: "NUMBER",
	REAL: "NUMBER",
	VARCHAR: "VARCHAR",
	CHAR: "CHAR",
	TEXT: "TEXT",
	TINYTEXT: "TEXT",
	MEDIUMTEXT: "TEXT",
	LONGTEXT: "TEXT",
	STRING: "TEXT",
	BOOLEAN: "BOOLEAN",
	BOOL: "BOOLEAN",
	JSON: "JSON",
	DATETIME: "DATETIME",
	TIMESTAMP: "DATETIME",
	BLOB: "BLOB",
	TINYBLOB: "BLOB",
	MEDIUMBLOB: "BLOB",
	LONGBLOB: "BLOB",
	BINARY: "BLOB",
	VARBINARY: "BLOB",
	BYTEA: "BLOB",
	BUFFER: "BLOB",
	VECTOR3: "VECTOR3",
	VECTOR2: "VECTOR2",
	COLOR3: "COLOR3",
	CFRAME: "CFRAME",
};

export const comparisonOperators = <const>["=", "!=", "<>", "<", "<=", ">", ">="];
export const arithmeticOperators = <const>["+", "-", "*", "/", "%"];
export const logicalOperators = <const>["AND", "OR"];
export const sortDirections = <const>["ASC", "DESC"];

export const aggregateFunctions = <const>["COUNT", "SUM", "AVG", "MIN", "MAX"];
export const scalarFunctions = <const>[
	"LOWER",
	"UPPER",
	"LENGTH",
	"CHAR_LENGTH",
	"CONCAT",
	"SUBSTRING",
	"TRIM",
	"REPLACE",
	"ABS",
	"ROUND",
	"FLOOR",
	"CEIL",
	"CEILING",
	"MOD",
	"POW",
	"SQRT",
	"GREATEST",
	"LEAST",
	"COALESCE",
	"IFNULL",
	"NULLIF",
	"IF",
	"NOW",
	"UNIX_TIMESTAMP",
	"VALUES",
	"VECTOR3",
	"VECTOR2",
	"COLOR3",
	"COLOR3RGB",
	"CFRAME",
	"MAGNITUDE",
];

/** Words that can't be used as a bare identifier or alias. Wrap them in backticks to use them as names. */
export const reservedWords = <const>[
	"SELECT",
	"FROM",
	"WHERE",
	"GROUP",
	"BY",
	"HAVING",
	"ORDER",
	"LIMIT",
	"OFFSET",
	"INSERT",
	"IGNORE",
	"INTO",
	"VALUES",
	"UPDATE",
	"SET",
	"DELETE",
	"CREATE",
	"TABLE",
	"DROP",
	"ALTER",
	"TRUNCATE",
	"AND",
	"OR",
	"NOT",
	"IN",
	"IS",
	"NULL",
	"TRUE",
	"FALSE",
	"LIKE",
	"BETWEEN",
	"AS",
	"ON",
	"DUPLICATE",
	"DISTINCT",
	"ASC",
	"DESC",
	"PRIMARY",
	"KEY",
	"UNIQUE",
	"DEFAULT",
	"JOIN",
	"UNION",
];

export const statementKinds = <const>[
	"SELECT",
	"INSERT",
	"UPDATE",
	"DELETE",
	"CREATE_TABLE",
	"DROP_TABLE",
	"TRUNCATE",
	"ALTER_TABLE",
	"SHOW_TABLES",
	"DESCRIBE",
	"SHOW_CREATE_TABLE",
	"BEGIN",
	"COMMIT",
	"ROLLBACK",
	"IMPORT",
	"LOCK",
	"UNLOCK",
];

/** Statements that change stored rows or schemas. */
export const writeStatementKinds = <const>[
	"INSERT",
	"UPDATE",
	"DELETE",
	"CREATE_TABLE",
	"DROP_TABLE",
	"TRUNCATE",
	"ALTER_TABLE",
];

export const formatStyles = <const>["mysql", "markdown", "compact", "vertical"];

/** MySQL error numbers where one exists; Sequel-only errors use 9xxx. */
export const errorCodes = <const>{
	ER_PARSE_ERROR: 1064,
	ER_NO_SUCH_TABLE: 1146,
	ER_TABLE_EXISTS_ERROR: 1050,
	ER_BAD_TABLE_ERROR: 1051,
	ER_BAD_FIELD_ERROR: 1054,
	ER_DUP_FIELDNAME: 1060,
	ER_DUP_ENTRY: 1062,
	ER_MULTIPLE_PRI_KEY: 1068,
	ER_WRONG_AUTO_KEY: 1075,
	ER_CANT_DROP_FIELD_OR_KEY: 1091,
	ER_WRONG_VALUE_COUNT_ON_ROW: 1136,
	ER_BAD_NULL_ERROR: 1048,
	ER_INVALID_GROUP_FUNC_USE: 1111,
	ER_LOCK_WAIT_TIMEOUT: 1205,
	ER_LOCK_NOT_HELD: 1207,
	ER_WRONG_ARGUMENTS: 1210,
	ER_NOT_SUPPORTED_YET: 1235,
	ER_SP_DOES_NOT_EXIST: 1305,
	ER_TRUNCATED_WRONG_VALUE: 1366,
	ER_DATA_TOO_LONG: 1406,
	ER_INVALID_JSON_TEXT: 3140,
	ER_STORAGE: 9000,
	ER_KEY_TOO_LONG: 9001,
	ER_PARAMETER_MISSING: 9002,
	ER_INVALID_OPTIONS: 9003,
	ER_CORRUPT_SHARD: 1194,
};

export const defaultSequelOptions = <const>{
	name: "default",
	shards: 8,
	maxShards: 256,
	cacheLifetime: 0,
	schemaCacheLifetime: 5,
	strict: true,
	verbose: false,
	parseCacheSize: 256,
	lockLifetime: 120,
	lockHeartbeat: 30,
	lockWait: 10,
	lockRetryInterval: 1,
	releaseLocksOnClose: true,
	storage: <"JSON" | "COMPACT" | "PACKED">"COMPACT",
};

/** How a table's shards are saved. See the README's "Storage formats" section for the trade-offs. */
export const storageFormats = <const>["JSON", "COMPACT", "PACKED"];

/** The hidden primary key added to tables created without one. */
export const hiddenRowId = "__rowid";

export type DataType = ArrayUnionViewable<typeof dataTypes>;
export type StorageFormat = ArrayUnionViewable<typeof storageFormats>;
export type ComparisonOperator = ArrayUnionViewable<typeof comparisonOperators>;
export type ArithmeticOperator = ArrayUnionViewable<typeof arithmeticOperators>;
export type LogicalOperator = ArrayUnionViewable<typeof logicalOperators>;
export type SortDirection = ArrayUnionViewable<typeof sortDirections>;
export type AggregateFunction = ArrayUnionViewable<typeof aggregateFunctions>;
export type ScalarFunction = ArrayUnionViewable<typeof scalarFunctions>;
export type ReservedWord = ArrayUnionViewable<typeof reservedWords>;
export type StatementKind = ArrayUnionViewable<typeof statementKinds>;
export type WriteStatementKind = ArrayUnionViewable<typeof writeStatementKinds>;
export type FormatStyle = ArrayUnionViewable<typeof formatStyles>;
export type ErrorCode = keyof typeof errorCodes;
