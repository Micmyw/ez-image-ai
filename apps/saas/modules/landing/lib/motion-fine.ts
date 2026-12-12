import { MOTION_LAYERS } from "@repo/config/client";

import { composeScene } from "./motion-scenes";

export function asPng(canvas: HTMLCanvasElement) {
	return new Promise<Blob>((resolve, reject) =>
		canvas.toBlob((file) => (file ? resolve(file) : reject(new Error("PNG_ENCODE"))), "image/png"),
	);
}

export async function prepareReference(image: ImageBitmap, owner: string) {
	const scale = Math.min(1, 1280 / Math.max(image.width, image.height));
	const canvas = document.createElement("canvas");
	canvas.width = Math.round(image.width * scale);
	canvas.height = Math.round(image.height * scale);
	canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
	const png = await asPng(canvas);
	const digest = await crypto.subtle.digest("SHA-256", await png.arrayBuffer());
	const key =
		"motion:1:" +
		owner +
		":" +
		Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
	return { key, file: new File([png], "photo.png", { type: "image/png" }) };
}

async function readLayer(url: string, signal: AbortSignal) {
	const response = await fetch(url, { signal, cache: "no-store", referrerPolicy: "no-referrer" });
	if (!response.ok || Number(response.headers.get("Content-Length")) > 25 * 1024 * 1024)
		throw new Error("LAYER_ACCESS");
	const blob = await response.blob();
	const header = new DataView(await blob.slice(0, 24).arrayBuffer());
	if (
		header.byteLength < 24 ||
		header.getUint32(0) !== 0x89504e47 ||
		header.getUint32(4) !== 0x0d0a1a0a ||
		header.getUint32(16) * header.getUint32(20) > 4194304 ||
		Math.max(header.getUint32(16), header.getUint32(20)) > 4096
	)
		throw new Error("LAYER_FORMAT");
	signal.throwIfAborted();
	const bitmap = await createImageBitmap(blob);
	try {
		signal.throwIfAborted();
		const canvas = document.createElement("canvas");
		const { width, height } = bitmap;
		canvas.width = width;
		canvas.height = height;
		const context = canvas.getContext("2d")!;
		context.drawImage(bitmap, 0, 0);
		const pixels = context.getImageData(0, 0, width, height).data;
		let visible = false,
			transparent = false;
		for (let i = 3; i < pixels.length; i += 4) {
			if (pixels[i]! > 0) visible = true;
			if (pixels[i]! < 255) transparent = true;
			if (visible && transparent) break;
		}
		if (!visible) throw new Error("LAYER_EMPTY");
		return { canvas, transparent };
	} finally {
		bitmap.close();
	}
}

// Keep the provider's element order, including the areas it restored behind occluding objects.
export async function prepareFineScene(urls: string[], signal: AbortSignal) {
	if (
		urls.length < MOTION_LAYERS.minCount ||
		urls.length > MOTION_LAYERS.count ||
		new Set(urls).size !== urls.length
	)
		throw new Error("LAYER_COUNT");
	const layers = await Promise.all(urls.map((url) => readLayer(url, signal)));
	const [background, extra] = layers.filter((layer) => !layer.transparent);
	if (
		!background ||
		extra ||
		layers.some(
			({ canvas }) =>
				canvas.width !== background.canvas.width || canvas.height !== background.canvas.height,
		)
	)
		throw new Error("LAYER_ALIGNMENT");
	return composeScene([
		background.canvas,
		...layers.filter((layer) => layer.transparent).map((layer) => layer.canvas),
	]);
}
