import type { ToolId } from "./catalog";

export const MAX_BATCH = 10;
export const MAX_FILE_BYTES = 25_000_000;
export const MAX_BATCH_BYTES = 80_000_000;
export const MAX_RESULT_BYTES = 100_000_000;

export const extensions = {
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/png": "png",
} as const;
export type OutputType = keyof typeof extensions;
export type SourceType = OutputType | "image/heic";

export class ToolError extends Error {}

export function readableError(error: unknown) {
	return error instanceof ToolError
		? error.message
		: "This file couldn’t be processed. Try another photo or a smaller copy.";
}

export function formatBytes(size: number) {
	if (size < 1000) return `${size} B`;
	if (size < 1_000_000) return `${(size / 1000).toFixed(size < 10000 ? 1 : 0)} KB`;
	return `${(size / 1_000_000).toFixed(2)} MB`;
}

export function resultName(name: string, type: OutputType, action: ToolId | "original") {
	const base =
		name
			.replace(/\.[^.]*$/, "")
			.replace(/[^\p{L}\p{N}_() -]/gu, "_")
			.trim()
			.slice(0, 100) || "photo";
	const suffix = { compress: "-compressed", heic: "", blur: "-edited", original: "-original" }[
		action
	];
	return `${base}${suffix}.${extensions[type]}`;
}

export function uniqueNames(names: string[]) {
	const seen = new Set<string>();
	return names.map((name) => {
		let next = name;
		let i = 2;
		const ext = name.match(/\.[^.]+$/)?.[0] ?? "";
		const base = name.slice(0, name.length - ext.length);
		while (seen.has(next.toLowerCase())) next = `${base} (${i++})${ext}`;
		seen.add(next.toLowerCase());
		return next;
	});
}

export function validateBatch(files: readonly File[], tool: ToolId) {
	if (tool === "blur" && files.length > 1) return "Choose one photo at a time to blur.";
	if (files.length > MAX_BATCH) return `Choose up to ${MAX_BATCH} images at once.`;
	if (files.reduce((bytes, file) => bytes + file.size, 0) > MAX_BATCH_BYTES)
		return "Keep the batch under 80 MB. Try fewer photos.";
	return null;
}

export function checkDimensions(width: number, height: number, tool: ToolId) {
	const max = tool === "blur" ? 16 : 26;
	if (
		width <= 0 ||
		height <= 0 ||
		width > 8192 ||
		height > 8192 ||
		width * height > max * 1_000_000
	)
		throw new ToolError(`Choose an image up to ${max} megapixels and 8,192 px per side.`);
}

function illegalFormat(tool: ToolId): never {
	throw new ToolError(
		tool === "heic" ? "Choose an HEIC or HEIF photo." : "Choose a still JPG, PNG or WebP image.",
	);
}

// Check the file itself, including drops and pasted files. A browser-supplied
// MIME type may be empty, especially for HEIF on Windows.
export async function inspectImage(file: File, tool: ToolId): Promise<SourceType> {
	if (!file.size || file.size > MAX_FILE_BYTES)
		throw new ToolError("Choose a non-empty file up to 25 MB.");
	const header = new Uint8Array(await file.slice(0, 1024 * 1024).arrayBuffer());
	const view = new DataView(header.buffer);
	const word = (at: number) => String.fromCharCode(...header.subarray(at, at + 4));
	if (header.length < 12) return illegalFormat(tool);
	if (tool === "heic") {
		const end = Math.min(view.getUint32(0), header.length, 256);
		const brands = [];
		for (let k = 8; k + 4 <= end; k += 4) if (k !== 12) brands.push(word(k));
		if (
			word(4) !== "ftyp" ||
			brands.some((v) => v === "avif" || v === "avis") ||
			!brands.some((v) => /^(hei[csfxm]|hev[csxm]|mif1|msf1)$/.test(v))
		)
			return illegalFormat(tool);
		// HEIF can describe a tiled image and multiple auxiliary images.
		for (let k = 4; k + 16 <= header.length; k++) {
			if (header[k] === 105 && word(k) === "ispe" && view.getUint32(k - 4) === 20)
				checkDimensions(view.getUint32(k + 8), view.getUint32(k + 12), tool);
		}
		return "image/heic";
	}
	if (
		header.length >= 33 &&
		view.getUint32(0) === 0x89504e47 &&
		view.getUint32(4) === 0x0d0a1a0a &&
		word(12) === "IHDR"
	) {
		checkDimensions(view.getUint32(16), view.getUint32(20), tool);
		for (let k = 33; k + 8 <= header.length; k += 12 + view.getUint32(k)) {
			const chunk = word(k + 4);
			if (chunk === "IDAT") break;
			if (chunk === "acTL") return illegalFormat(tool);
		}
		return "image/png";
	}
	if (word(0) === "RIFF" && word(8) === "WEBP" && header.length >= 30) {
		if (word(12) === "VP8X") {
			if (header[20]! & 2) return illegalFormat(tool);
			checkDimensions(
				(view.getUint32(23, true) >>> 8) + 1,
				(view.getUint32(26, true) >>> 8) + 1,
				tool,
			);
		} else if (word(12) === "VP8L") {
			const size = view.getUint32(21, true);
			checkDimensions((size & 0x3fff) + 1, ((size >>> 14) & 0x3fff) + 1, tool);
		} else if (word(12) === "VP8 ") {
			checkDimensions(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff, tool);
		} else return illegalFormat(tool);
		return "image/webp";
	}
	if (view.getUint16(0) === 0xffd8) {
		for (let k = 2; k + 9 <= header.length && header[k] === 255;) {
			if (header[k + 1] === 255) {
				k++;
				continue;
			}
			const tag = header[k + 1]!;
			const length = view.getUint16(k + 2);
			if (length < 2 || tag === 0xda) break;
			if (tag >= 0xc0 && tag <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(tag)) {
				checkDimensions(view.getUint16(k + 7), view.getUint16(k + 5), tool);
				return "image/jpeg";
			}
			k += 2 + length;
		}
	}
	return illegalFormat(tool);
}
