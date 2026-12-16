const MAX_CALLBACK_BYTES = 64 * 1024;

/** Both callbacks authenticate the URL before reading a strictly bounded body.
 * Keep original bytes for signature verification, including split UTF-8. */
export async function readImageCallbackBytes(request: Request): Promise<Uint8Array> {
	if (Number(request.headers.get("content-length")) > MAX_CALLBACK_BYTES || !request.body)
		throw new Error("INVALID_BODY");
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > MAX_CALLBACK_BYTES) {
				await reader.cancel();
				throw new Error("INVALID_BODY");
			}
			if (value.byteLength) chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	if (chunks.length === 1) return chunks[0]!;
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}
