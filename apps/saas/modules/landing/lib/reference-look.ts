import { release, surface } from "../../free-tools/canvas";
import { checkDimensions, inspectImage, readableError, ToolError } from "../../free-tools/files";

export type ReferenceLook = {
	colors: string[];
	label: string;
	tone: string;
	contrast: string;
	brighterSide: string | null;
};

type Swatch = { r: number; g: number; b: number; brightness: number; weight: number };

// Keep real sample pixels. Favor common colors, then colors that add something
// new to the palette. A single-color image should give just one swatch.
function palette(candidates: Swatch[]) {
	const selected: Swatch[] = [];
	while (selected.length < 5) {
		let best: Swatch | undefined;
		let bestScore = 0;
		for (const color of candidates) {
			let distance = Infinity;
			for (const { r, g, b } of selected) {
				distance = Math.min(distance, (color.r - r) ** 2 + (color.g - g) ** 2 + (color.b - b) ** 2);
			}
			if (distance < 32 ** 2) continue;
			const score = color.weight * (selected.length ? distance : 1);
			if (score > bestScore) {
				bestScore = score;
				best = color;
			}
		}
		if (!best) break;
		selected.push(best);
	}
	return selected
		.sort((a, b) => a.brightness - b.brightness)
		.map(({ r, g, b }) => "#" + ((r << 16) | (g << 8) | b).toString(16).padStart(6, "0"));
}

type Region = { weight: number; sum: number };

export function sampleReferenceLook({
	data,
	width,
	height,
}: Pick<ImageData, "data" | "width" | "height">): ReferenceLook {
	const bins = new Map<number, Swatch>();
	const left = { sum: 0, weight: 0 };
	const right = { sum: 0, weight: 0 };
	const top = { sum: 0, weight: 0 };
	const bottom = { sum: 0, weight: 0 };
	let total = 0;
	let sum = 0;
	let squares = 0;
	for (let i = 0; i < data.length; i += 4) {
		const weight = data[i + 3]!;
		if (!weight) continue;
		const r = data[i]!;
		const g = data[i + 1]!;
		const b = data[i + 2]!;
		const brightness = 0.2126 * r + 0.7152 * g + 0.0722 * b;
		const key = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
		const bin = bins.get(key);
		if (bin) bin.weight += weight;
		else bins.set(key, { r, g, b, brightness, weight });

		total += weight;
		sum += weight * brightness;
		squares += weight * brightness ** 2;
		// Skip the central row or column when the sample has an odd side.
		const x = ((i / 4) % width) - (width - 1) / 2;
		const y = Math.floor(i / 4 / width) - (height - 1) / 2;
		if (y) {
			const row = y < 0 ? top : bottom;
			row.sum += weight * brightness;
			row.weight += weight;
		}
		if (x) {
			const column = x < 0 ? left : right;
			column.sum += weight * brightness;
			column.weight += weight;
		}
	}
	if (!total) throw new ToolError("This image is transparent. Choose one with visible colors.");

	// Only describe a difference across the frame when both halves have
	// enough visible pixels. This says nothing about the actual light source.
	function difference(a: Region, b: Region) {
		return Math.min(a.weight, b.weight) < total / 4 ? 0 : a.sum / a.weight - b.sum / b.weight;
	}
	const horizontal = difference(left, right);
	const vertical = difference(top, bottom);
	let brighterSide = null;
	if (Math.abs(horizontal) >= 32 && Math.abs(horizontal) >= Math.abs(vertical)) {
		brighterSide = horizontal > 0 ? "left" : "right";
	} else if (Math.abs(vertical) >= 32) {
		brighterSide = vertical > 0 ? "top" : "bottom";
	}
	const mean = sum / total;
	const spread = Math.sqrt(Math.max(0, squares / total - mean ** 2));
	const tone = mean < 90 ? "Dark" : mean > 165 ? "Bright" : "Midtone";
	const contrast = spread < 34 ? "soft" : spread > 68 ? "strong" : "moderate";
	return {
		colors: palette([...bins.values()]),
		label: `${tone} · ${contrast} contrast`,
		tone,
		contrast,
		brighterSide,
	};
}

export async function readReferenceLook(file: File, signal: AbortSignal): Promise<ReferenceLook> {
	try {
		signal.throwIfAborted();
		// Reuse the still JPG, PNG and WebP header and dimension checks.
		await inspectImage(file, "compress");
		signal.throwIfAborted();
		const image = new Image();
		const url = URL.createObjectURL(file);
		const clear = () => image.removeAttribute("src");
		try {
			signal.addEventListener("abort", clear, { once: true });
			image.src = url;
			await image.decode();
			signal.throwIfAborted();
			const { naturalWidth: width, naturalHeight: height } = image;
			checkDimensions(width, height, "compress");
			const scale = Math.min(1, 96 / Math.max(width, height));
			const w = Math.max(1, Math.round(width * scale));
			const h = Math.max(1, Math.round(height * scale));
			const ctx = surface(w, h, true);
			try {
				ctx.drawImage(image, 0, 0, w, h);
				return sampleReferenceLook(ctx.getImageData(0, 0, w, h));
			} finally {
				release(ctx.canvas);
			}
		} finally {
			signal.removeEventListener("abort", clear);
			clear();
			URL.revokeObjectURL(url);
		}
	} catch (error) {
		signal.throwIfAborted();
		throw new ToolError(readableError(error));
	}
}
