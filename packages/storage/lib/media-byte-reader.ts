// Workers fetch, request bodies and R2 can expose very small network chunks.
// Use workerd's native reader to coalesce them before crossing into JS.
// A bounded first read lets signature checks and first-byte timeouts run early.
export const MEDIA_STREAM_CHUNK_BYTES = 256 * 1024;

type WorkerReader = ReadableStreamBYOBReader & {
	readAtLeast(minimum: number, buffer: Uint8Array): Promise<ReadableStreamReadResult<Uint8Array>>;
};

export function mediaByteReader(stream: ReadableStream<Uint8Array>) {
	if (
		typeof ReadableStreamBYOBReader !== "undefined" &&
		"readAtLeast" in ReadableStreamBYOBReader.prototype
	) {
		let reader: WorkerReader;
		try {
			reader = stream.getReader({ mode: "byob" }) as WorkerReader;
		} catch {
			// A JS-produced stream need not have a byte controller.
			return stream.getReader();
		}
		let received = 0;
		return {
			async read() {
				const result = await reader.readAtLeast(
					received < 64 ? 1 : MEDIA_STREAM_CHUNK_BYTES,
					new Uint8Array(received < 64 ? 16 * 1024 : MEDIA_STREAM_CHUNK_BYTES),
				);
				if (!result.done) received += result.value.byteLength;
				return result;
			},
			cancel: (reason?: unknown) => reader.cancel(reason),
			releaseLock: () => reader.releaseLock(),
		};
	}
	return stream.getReader();
}

/** Check each bounded read before forwarding it. A cancelled read is never EOF. */
export function checkedMediaStream(
	source: ReadableStream<Uint8Array>,
	check: (chunk: Uint8Array, total: number) => void,
	finish?: (total: number) => void,
) {
	const reader = mediaByteReader(source);
	let total = 0;
	let cancelled = false;
	async function cancel(reason: unknown) {
		cancelled = true;
		try {
			await reader.cancel(reason);
		} finally {
			reader.releaseLock();
		}
	}
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					const result = await reader.read();
					if (cancelled) return;
					if (result.done) {
						finish?.(total);
						reader.releaseLock();
						controller.close();
						return;
					}
					total += result.value.byteLength;
					check(result.value, total);
					controller.enqueue(result.value);
				} catch (error) {
					if (!cancelled) await cancel(error).catch(() => undefined);
					throw error;
				}
			},
			cancel,
		},
		{ highWaterMark: 0 },
	);
}
