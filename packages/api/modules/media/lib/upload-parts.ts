export interface MultipartCompletionPart {
	partNumber: number;
	etag: string;
}

export function validateMultipartCompletionParts(
	parts: MultipartCompletionPart[],
	expectedBytes: number,
	partSize: number,
): void {
	const partCount = Math.ceil(expectedBytes / partSize);
	for (const [index, part] of parts.entries()) {
		if (part.partNumber !== index + 1) {
			throw new Error("Multipart completion parts must be unique and ordered");
		}
		if (!part.etag.trim()) throw new Error("Multipart completion ETag is invalid");
	}
	if (parts.length !== partCount) {
		throw new Error("Multipart completion must include every expected part");
	}
}
