import type { ToolId } from "./catalog";
import { checkDimensions, inspectImage, ToolError, type OutputType } from "./files";

export function surface(width: number, height: number, readable = false) {
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	const context = canvas.getContext("2d", { willReadFrequently: readable });
	if (!context) throw new ToolError("There isn’t enough space for this photo. Try a smaller copy.");
	return context;
}

export function release(canvas: HTMLCanvasElement) {
	canvas.width = canvas.height = 1;
}

async function decode(file: File, heic: boolean) {
	try {
		return await createImageBitmap(file, { imageOrientation: "from-image" });
	} catch {
		// Safari may support an image in <img> before supporting it in ImageBitmap.
		const url = URL.createObjectURL(file);
		try {
			const image = new Image();
			image.src = url;
			await image.decode();
			return image;
		} catch {
			if (!heic) throw new ToolError("This photo can’t be opened. Try another JPG, PNG or WebP.");
		} finally {
			URL.revokeObjectURL(url);
		}
	}
	// This build of libheif runs in its own JS worker. Keep its entire import
	// out of the server graph, including the website Worker on Cloudflare.
	if (typeof window !== "undefined") {
		try {
			const { heicTo } = await import("heic-to/csp");
			return await heicTo({ blob: file, type: "bitmap" });
		} catch {
			throw new ToolError(
				"Couldn’t open this HEIC. Check that the full photo is on your device, then try again.",
			);
		}
	}
	throw new ToolError("Open this tool in a browser.");
}

export async function readPhoto(file: File, tool: ToolId, signal: AbortSignal) {
	const type = await inspectImage(file, tool);
	signal.throwIfAborted();
	const source = await decode(file, type === "image/heic");
	try {
		signal.throwIfAborted();
		const width = "naturalWidth" in source ? source.naturalWidth : source.width;
		const height = "naturalHeight" in source ? source.naturalHeight : source.height;
		checkDimensions(width, height, tool);
		const ctx = surface(width, height, type === "image/png");
		ctx.drawImage(source, 0, 0, width, height);
		return { canvas: ctx.canvas, type };
	} finally {
		if ("close" in source) source.close();
	}
}

export function encode(canvas: HTMLCanvasElement, type: OutputType, quality?: number) {
	return new Promise<Blob>((resolve, reject) => {
		canvas.toBlob(
			(blob) => {
				if (!blob || blob.size === 0)
					reject(new ToolError("Unable to save this image. Try a smaller photo."));
				else if (blob.type !== type)
					reject(new ToolError("This browser can’t export this format. Choose JPG or PNG."));
				else resolve(blob);
			},
			type,
			quality,
		);
	});
}

export function saveFile(blob: Blob, filename: string) {
	const url = URL.createObjectURL(blob);
	const anchor = document.createElement("a");
	anchor.download = filename;
	anchor.href = url;
	document.body.append(anchor);
	anchor.click();
	anchor.remove();
	window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
