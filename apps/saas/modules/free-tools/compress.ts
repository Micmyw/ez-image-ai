import { encode, readPhoto, release, surface } from "./canvas";
import { type OutputType, resultName, ToolError } from "./files";

export type Settings = {
	format: OutputType | "same";
	quality: number;
	targetKB: number | null;
};

export type Processed = {
	blob: Blob;
	name: string;
	width: number;
	height: number;
	keptOriginal: boolean;
	missedTarget: boolean;
};

// Canvas ignores PNG quality. Quantize the color channels ourselves, leaving
// the alpha channel intact. Re-read the original for every candidate.
export function quantizeColors(bytes: Uint8ClampedArray, quality: number) {
	const levels = Math.max(3, Math.round(255 / (1 + (100 - quality) ** 1.35 / 9)));
	const table = Uint8ClampedArray.from(
		{ length: 256 },
		(_, i) => (Math.round((i * levels) / 255) * 255) / levels,
	);
	for (let i = 0; i < bytes.length; i += 4) {
		for (let channel = i; channel < i + 3; channel++) {
			bytes[channel] = bytes[i + 3] === 0 ? 0 : table[bytes[channel]!]!;
		}
	}
}

async function quantizedPng(source: HTMLCanvasElement, quality: number, signal: AbortSignal) {
	if (quality === 100) return encode(source, "image/png");
	const { width, height } = source;
	const dest = surface(width, height);
	const original = source.getContext("2d")!;
	try {
		// Limit the temporary readback even for large PNGs and yield to input.
		const rows = Math.max(1, Math.floor(1_048_576 / width));
		for (let y = 0; y < height; y += rows) {
			signal.throwIfAborted();
			const strip = original.getImageData(0, y, width, Math.min(height - y, rows));
			quantizeColors(strip.data, quality);
			dest.putImageData(strip, 0, y);
			if (y + rows < height) await new Promise((resolve) => setTimeout(resolve, 0));
		}
		return await encode(dest.canvas, "image/png");
	} finally {
		release(dest.canvas);
	}
}

// A byte limit is a goal, not permission to resize. Use the best fitting
// candidate actually seen, even when a browser encoder is non-monotonic.
export async function fitToSize(target: number, render: (quality: number) => Promise<Blob>) {
	let low = 5;
	let high = 98;
	let best = await render(low);
	if (best.size >= target) return best;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		const candidate = await render(mid);
		if (candidate.size <= target) {
			low = mid;
			best = candidate;
		} else high = mid - 1;
	}
	return best;
}

export async function processPhoto(
	file: File,
	tool: "compress" | "heic",
	settings: Settings,
	signal: AbortSignal,
	singleHeic?: { current: HTMLCanvasElement | null },
): Promise<Processed> {
	const { targetKB } = settings;
	if (targetKB !== null && (!Number.isInteger(targetKB) || targetKB < 1 || targetKB > 25_000))
		throw new ToolError("Choose a whole number between 1 and 25,000 KB.");
	const target = targetKB === null ? null : targetKB * 1000;
	const { canvas, type } = singleHeic?.current
		? { canvas: singleHeic.current, type: "image/heic" as const }
		: await readPhoto(file, tool, signal);
	try {
		signal.throwIfAborted();
		const { width, height } = canvas;
		const output =
			type === "image/heic" ? "image/jpeg" : settings.format === "same" ? type : settings.format;
		if (output === "image/jpeg" && type !== output && !singleHeic?.current) {
			const ctx = canvas.getContext("2d")!;
			ctx.globalCompositeOperation = "destination-over";
			ctx.fillStyle = "white";
			ctx.fillRect(0, 0, width, height);
		}
		// One HEIC only ever produces JPG. Keep its decoded pixels for quality
		// changes, never retain an entire batch or flatten a reusable PNG.
		if (singleHeic && type === "image/heic") singleHeic.current = canvas;
		const render = (quality: number) => {
			signal.throwIfAborted();
			return output === "image/png"
				? quantizedPng(canvas, quality, signal)
				: encode(canvas, output, quality / 100);
		};
		const candidate =
			target === null
				? await render(settings.quality)
				: type === output && file.size <= target
					? file
					: await fitToSize(target, render);
		const keptOriginal = type === output && candidate.size >= file.size;
		const blob = keptOriginal ? file : candidate;
		return {
			blob,
			name: resultName(file.name, output, keptOriginal ? "original" : tool),
			width,
			height,
			keptOriginal,
			missedTarget: target !== null && blob.size > target,
		};
	} finally {
		if (singleHeic?.current !== canvas) release(canvas);
	}
}
