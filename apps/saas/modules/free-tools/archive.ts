import type { Processed } from "./compress";
import { uniqueNames } from "./files";

export async function archivePhotos(results: readonly Processed[], signal?: AbortSignal) {
	const { zipSync } = await import("fflate");
	const files: Record<string, Uint8Array> = Object.create(null);
	const names = uniqueNames(results.map((item) => item.name));
	for (const [i, item] of results.entries()) {
		signal?.throwIfAborted();
		files[names[i]!] = new Uint8Array(await item.blob.arrayBuffer());
	}
	signal?.throwIfAborted();
	// Images are already compressed. Storing avoids redundant
	// DEFLATE work on the main thread.
	return new Blob([zipSync(files, { level: 0 })], { type: "application/zip" });
}
