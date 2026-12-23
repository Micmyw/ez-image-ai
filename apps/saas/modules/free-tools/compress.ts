import { encode, readPhoto, release, surface } from "./canvas";
import { type OutputType, type SourceType, resultName, ToolError } from "./files";
import {
	invalidEdgeMessage,
	invalidTargetMessage,
	targetBytes,
	validEdge,
	validTarget,
} from "./presets";

export type Settings = {
	format?: OutputType | "same";
	quality: number;
	targetKB: number | null;
	maxWidth?: number | null;
	maxHeight?: number | null;
	strict?: boolean;
	resizeIfNeeded?: boolean;
};

type Dimensions = { width: number; height: number };

export function outputFormat(type: SourceType, format?: Settings["format"]): OutputType {
	if (format && format !== "same") return format;
	return type === "image/heic" ? "image/jpeg" : type;
}

export function boundDimensions(
	{ width, height }: Dimensions,
	{ maxWidth, maxHeight }: Pick<Settings, "maxWidth" | "maxHeight">,
): Dimensions {
	if (!validEdge(maxWidth) || !validEdge(maxHeight)) throw new ToolError(invalidEdgeMessage);
	const scale = Math.min(1, (maxWidth ?? width) / width, (maxHeight ?? height) / height);
	return {
		width: Math.max(1, Math.round(width * scale)),
		height: Math.max(1, Math.round(height * scale)),
	};
}

export type Processed = {
	blob: Blob;
	name: string;
	width: number;
	height: number;
	resizedFrom?: Dimensions;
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

async function renderPhoto(
	source: HTMLCanvasElement,
	type: SourceType,
	output: OutputType,
	{ width, height }: Dimensions,
	turns: number,
	quality: number,
	target: number | null,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const flatten = output === "image/jpeg" && type !== "image/jpeg";
	const transform = !!turns || flatten || width !== source.width || height !== source.height;
	const quantize = output === "image/png" && (target !== null || quality !== 100);
	// Only one work surface, even for a rotated 26 MP photo. Never fill the
	// cached HEIC itself: a later PNG or WebP export may need its transparency.
	const dest = transform || quantize ? surface(width, height, transform && quantize) : null;
	function draw(ctx: CanvasRenderingContext2D) {
		ctx.resetTransform();
		if (flatten) {
			ctx.fillStyle = "white";
			ctx.fillRect(0, 0, width, height);
		} else if (quantize) {
			ctx.clearRect(0, 0, width, height);
		}
		if (turns === 1) ctx.setTransform(0, 1, -1, 0, width, 0);
		else if (turns === 2) ctx.setTransform(-1, 0, 0, -1, width, height);
		else if (turns === 3) ctx.setTransform(0, -1, 1, 0, 0, height);
		ctx.imageSmoothingQuality = "high";
		ctx.drawImage(source, 0, 0, turns % 2 ? height : width, turns % 2 ? width : height);
	}
	async function render(level: number) {
		signal.throwIfAborted();
		if (!quantize || !dest) return encode(dest?.canvas ?? source, output, level / 100);
		// Redraw a transformed PNG before quantizing each candidate. A previous
		// color reduction must not affect the next quality level.
		if (transform) draw(dest);
		const pixels = transform ? dest : source.getContext("2d")!;
		const rows = Math.max(1, Math.floor(1_048_576 / width));
		for (let y = 0; y < height; y += rows) {
			signal.throwIfAborted();
			const strip = pixels.getImageData(0, y, width, Math.min(height - y, rows));
			quantizeColors(strip.data, level);
			dest.putImageData(strip, 0, y);
			if (y + rows < height) await new Promise((resolve) => setTimeout(resolve, 0));
		}
		return encode(dest.canvas, "image/png");
	}
	try {
		if (dest && !quantize) draw(dest);
		return target === null ? await render(quality) : await fitToSize(target, render);
	} finally {
		if (dest) release(dest.canvas);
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

type Candidate = Dimensions & { blob: Blob };

export async function fitByResizing(
	original: Candidate,
	target: number,
	render: (size: Dimensions) => Promise<Blob>,
): Promise<Candidate> {
	const longEdge = Math.max(original.width, original.height);
	let best = original;
	let edge = longEdge;
	// Estimate the required pixel area from actual encoded bytes. Bound the
	// retries for noisy images and formats with a large fixed overhead.
	for (let i = 0; i < 6 && best.blob.size > target && edge > 1; i++) {
		edge = Math.max(1, Math.floor(edge * Math.min(0.8, Math.sqrt(target / best.blob.size))));
		const size = {
			width: Math.max(1, Math.round((original.width * edge) / longEdge)),
			height: Math.max(1, Math.round((original.height * edge) / longEdge)),
		};
		const blob = await render(size);
		if (blob.size < best.blob.size) best = { ...size, blob };
	}
	return best;
}

export async function processPhoto(
	file: File,
	tool: "compress" | "heic",
	settings: Settings,
	signal: AbortSignal,
	singleHeic?: { current: HTMLCanvasElement | null },
	turns = 0,
): Promise<Processed> {
	const { targetKB } = settings;
	if (targetKB !== null && !validTarget(targetKB)) throw new ToolError(invalidTargetMessage);
	const target = targetKB === null ? null : targetBytes(targetKB, settings.strict);
	const { canvas, type } = singleHeic?.current
		? { canvas: singleHeic.current, type: "image/heic" as const }
		: await readPhoto(file, tool, signal);
	try {
		signal.throwIfAborted();
		const output = outputFormat(type, settings.format);
		if (singleHeic && type === "image/heic") singleHeic.current = canvas;
		const rotation = ((turns % 4) + 4) % 4;
		const original =
			rotation % 2
				? { width: canvas.height, height: canvas.width }
				: { width: canvas.width, height: canvas.height };
		const size = boundDimensions(original, settings);
		const canKeep =
			type === output &&
			!rotation &&
			size.width === original.width &&
			size.height === original.height;
		const render = (bounds: Dimensions) =>
			renderPhoto(canvas, type, output, bounds, rotation, settings.quality, target, signal);
		const blob = canKeep && target !== null && file.size <= target ? file : await render(size);
		let candidate = { ...size, blob };
		if (target !== null && settings.resizeIfNeeded && blob.size > target) {
			candidate = await fitByResizing(candidate, target, render);
		}
		const resized = candidate.width !== original.width || candidate.height !== original.height;
		const keptOriginal = canKeep && !resized && candidate.blob.size >= file.size;
		// The filename and File.type can disagree with the inspected image.
		const result = keptOriginal
			? { ...original, blob: file.type === output ? file : file.slice(0, file.size, output) }
			: candidate;
		return {
			...result,
			name: resultName(file.name, output, keptOriginal ? "original" : tool),
			resizedFrom: resized ? original : undefined,
			keptOriginal,
			missedTarget: target !== null && result.blob.size > target,
		};
	} finally {
		if (singleHeic?.current !== canvas) release(canvas);
	}
}
