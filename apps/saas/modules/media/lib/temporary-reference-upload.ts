import { z } from "zod";

export const temporaryReferenceReceiptSchema = z
	.object({
		assetId: z.uuid(),
		token: z.string().min(1).max(2048),
		expiresAt: z.iso.datetime(),
	})
	.strict();
export type TemporaryReferenceReceipt = z.infer<typeof temporaryReferenceReceiptSchema>;

// File identity survives a pause/retry, but never persists any bytes or credentials.
const outstanding = new WeakMap<File, string>();
const uploaded = new WeakMap<TemporaryReferenceReceipt, number>();

export function temporaryUploadTime(receipt: TemporaryReferenceReceipt) {
	return uploaded.get(receipt);
}

export async function uploadTemporaryReferenceFile(
	file: File,
	signal: AbortSignal,
): Promise<TemporaryReferenceReceipt> {
	const pending = outstanding.get(file);
	const id = pending ?? crypto.randomUUID();
	outstanding.set(file, id);
	let checksum: string | undefined;
	const headers = {
		"Content-Type": file.type,
		"X-Upload-Size": String(file.size),
		"X-Upload-Id": id,
	};
	async function send(probe: boolean) {
		signal.throwIfAborted();
		if (probe && !checksum) {
			const { imageUploadChecksum } = await import("./prepare-image-upload");
			checksum = await imageUploadChecksum(file);
			signal.throwIfAborted();
		}
		const response = await fetch("/api/media/temporary-references", {
			method: "POST",
			signal,
			body: probe ? null : file,
			headers: checksum
				? {
						...headers,
						"X-Upload-Sha256": checksum,
						...(probe && { "X-Ezpic-Upload-Status": "1" }),
					}
				: headers,
		});
		if (probe && response.status === 204) return null;
		const result = await response.json();
		if (!response.ok)
			throw new Error(typeof result.code === "string" ? result.code : "UPLOAD_FAILED");
		const receipt = temporaryReferenceReceiptSchema.parse(result);
		signal.throwIfAborted();
		if (outstanding.get(file) === id) outstanding.delete(file);
		if (!probe && !pending) uploaded.set(receipt, Date.now());
		return receipt;
	}
	// Only an explicit retry may resend after the server reports a missing object.
	if (pending) {
		const saved = await send(true);
		if (saved) return saved;
	}
	try {
		return (await send(false))!;
	} catch (error) {
		if (!signal.aborted && (error instanceof TypeError || error instanceof SyntaxError)) {
			const saved = await send(true);
			if (saved) return saved;
		}
		throw error;
	}
}
