import { imageSize } from "image-size";

const headerLimit = 256 * 1024;
const maximumSide = 1568;

function rasterDimensions(bytes: Uint8Array) {
	// A partial VP8L header can be interpreted as a 1px image by image-size.
	if (bytes.length < (bytes[0] === 0x52 ? 30 : 24)) return;
	try {
		const image = imageSize(bytes);
		if (image.width > 0 && image.height > 0) return image;
	} catch {
		// Long or incomplete headers keep the conservative size. The real
		// decoder and complete source hash still validate the entire image.
	}
}

/** Inspect the first chunk in place. Only fragmented headers need a buffer. */
export async function readRasterHeader(source: ReadableStream<Uint8Array>) {
	const reader = source.getReader();
	try {
		const first = await reader.read();
		let prefix: Uint8Array = first.value ?? new Uint8Array();
		let dimensions = rasterDimensions(prefix.subarray(0, headerLimit));
		let remainder: Uint8Array | undefined;
		let length = prefix.length;
		let done = first.done;
		while (!dimensions && !done && length < headerLimit) {
			// Doubling bounds both rescans and copying even for one-byte chunks.
			const grown = new Uint8Array(Math.min(headerLimit, Math.max(32, length * 2)));
			grown.set(prefix);
			prefix = grown;
			while (length < prefix.length) {
				const next = remainder ?? (await reader.read()).value;
				if (!next) {
					done = true;
					break;
				}
				const count = Math.min(next.length, prefix.length - length);
				prefix.set(next.subarray(0, count), length);
				length += count;
				remainder = count < next.length ? next.subarray(count) : undefined;
			}
			prefix = prefix.subarray(0, length);
			dimensions = rasterDimensions(prefix);
		}
		return {
			dimensions,
			// 280 squared satisfies SeeAPI's 78,400-pixel minimum.
			side: dimensions
				? Math.min(maximumSide, Math.max(280, dimensions.width, dimensions.height))
				: maximumSide,
			source: new ReadableStream<Uint8Array>({
				start(controller) {
					if (prefix.length) controller.enqueue(prefix);
					if (remainder) controller.enqueue(remainder);
				},
				async pull(controller) {
					try {
						const next = await reader.read();
						if (next.done) {
							reader.releaseLock();
							controller.close();
						} else controller.enqueue(next.value);
					} catch (error) {
						reader.releaseLock();
						controller.error(error);
					}
				},
				async cancel(reason) {
					try {
						await reader.cancel(reason);
					} finally {
						reader.releaseLock();
					}
				},
			}),
		};
	} catch (error) {
		await reader.cancel().catch(() => undefined);
		reader.releaseLock();
		throw error;
	}
}
