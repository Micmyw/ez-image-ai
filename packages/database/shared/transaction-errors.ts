/** The connection arrived too late. No BEGIN or business statement was sent. */
export class SqlConnectionTimeout extends Error {
	readonly code = "SQL_CONNECTION_TIMEOUT";
	constructor() {
		super("SQL_CONNECTION_TIMEOUT");
	}
}

type AdapterCause = { originalCode?: unknown; kind?: unknown };

/** A transport failure or unknown COMMIT takes precedence over any older
 * adapter error. Never infer a rollback from a message or query text. */
function databaseCode(error: unknown) {
	if (!error || typeof error !== "object") return;
	const details = error as {
		code?: unknown;
		cause?: AdapterCause;
		meta?: { driverAdapterError?: { cause?: AdapterCause } };
	};
	if (details.code != null && details.code !== "P2010") return details.code;
	const cause = details.meta?.driverAdapterError?.cause ?? details.cause;
	if (cause?.originalCode != null) return cause.originalCode;
	if (cause?.kind === "TransactionWriteConflict") return "40001";
	if (cause?.kind === "UniqueConstraintViolation") return "23505";
}

export function isDatabaseSerializationConflict(error: unknown) {
	const code = databaseCode(error);
	return code === "P2034" || code === "40001";
}

export function isDatabaseUniqueConflict(error: unknown) {
	const code = databaseCode(error);
	return code === "P2002" || code === "23505";
}

export function isDatabaseLockNotAvailable(error: unknown) {
	return databaseCode(error) === "55P03";
}
