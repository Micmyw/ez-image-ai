const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const digit = new Uint8Array(128);
for (const character of ALPHABET) digit[character.charCodeAt(0)] = 1;

// Workers support the strict decoder. Node 22 and 24 still need the alphabet check.
const nativeDecode =
	"setFromBase64" in Uint8Array.prototype &&
	typeof Uint8Array.prototype.setFromBase64 === "function"
		? Uint8Array.prototype.setFromBase64
		: null;
const CHUNK_CHARS = 64 * 1024;

function paddingLength(value: string) {
	return value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
}

/** Encoded length includes padding, which does not contribute to the byte limit. */
export function decodedBase64ByteLength(value: string): number {
	return (value.length / 4) * 3 - paddingLength(value);
}

// Require a complete read and exact byte count. Even strict mode skips whitespace
// and can stop early when the destination fills up.
function decodeStrict(target: Uint8Array, value: string, expected: number): boolean {
	try {
		const { read, written } = nativeDecode!.call(target, value, { lastChunkHandling: "strict" });
		return read === value.length && written === expected;
	} catch (error) {
		if (error instanceof SyntaxError) return false;
		throw error;
	}
}

/** Check RFC 4648 encoding without allocating a second copy of a large image. */
export function isCanonicalBase64(value: unknown, maxBytes: number): value is string {
	if (
		typeof value !== "string" ||
		!value.length ||
		value.length % 4 !== 0 ||
		!Number.isSafeInteger(maxBytes) ||
		maxBytes <= 0
	)
		return false;

	const padding = paddingLength(value);
	if ((value.length / 4) * 3 - padding > maxBytes) return false;
	if (nativeDecode) {
		// Only the final chunk may be padded. Reuse at most 48 KiB within this check.
		const scratch = new Uint8Array((Math.min(CHUNK_CHARS, value.length) / 4) * 3);
		for (let start = 0; start < value.length; start += CHUNK_CHARS) {
			const part = value.slice(start, start + CHUNK_CHARS);
			const pad = start + part.length === value.length ? padding : 0;
			if (!decodeStrict(scratch, part, (part.length / 4) * 3 - pad)) return false;
		}
		return true;
	}
	// Repeating a four-character group over a multi-MiB string can exhaust V8's stack.
	const end = value.length - padding;
	for (let i = 0; i < end; i++) {
		if (!digit[value.charCodeAt(i)]) return false;
	}
	// The final sextet must have 2 or 4 zero bits for one or two padding characters.
	return padding === 0 || (ALPHABET.indexOf(value[end - 1]!) & (padding === 2 ? 15 : 3)) === 0;
}

/** Decode directly into the final buffer when the caller needs the full image. */
export function decodeCanonicalBase64(value: string, maxBytes: number): Buffer | null {
	if (!nativeDecode)
		return isCanonicalBase64(value, maxBytes) ? Buffer.from(value, "base64") : null;
	if (!value.length || value.length % 4 !== 0 || !Number.isSafeInteger(maxBytes)) return null;
	const length = decodedBase64ByteLength(value);
	if (length > maxBytes) return null;
	const bytes = Buffer.alloc(length);
	return decodeStrict(bytes, value, length) ? bytes : null;
}
