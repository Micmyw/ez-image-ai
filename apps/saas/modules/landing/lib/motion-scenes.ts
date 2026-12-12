import type { Point } from "./motion-camera";
import { findRegions } from "./motion-regions";

export type Scene = "balloons" | "bird" | "lighthouse";
type Photo = HTMLImageElement | ImageBitmap;
function surface(width: number, height: number, willReadFrequently = false) {
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	return canvas.getContext("2d", { willReadFrequently })!;
}

// Fill newly exposed background from valid surrounding pixels at progressively
// coarser scales. The original cutout is never painted on the clean plate.
function fillHoles(plate: CanvasRenderingContext2D) {
	const { width, height } = plate.canvas;
	if (width === 1 && height === 1) return;
	const small = surface(Math.ceil(width / 2), Math.ceil(height / 2));
	small.drawImage(plate.canvas, 0, 0, small.canvas.width, small.canvas.height);
	small.drawImage(small.canvas, 0, 0);
	fillHoles(small);
	plate.globalCompositeOperation = "destination-over";
	plate.drawImage(small.canvas, 0, 0, width, height);
	plate.globalCompositeOperation = "source-over";
}

function autoMasks(photo: Photo) {
	const { width, height } = dimensions(photo, 480);
	const preview = surface(width, height, true);
	preview.drawImage(photo, 0, 0, width, height);
	const { labels, objects } = findRegions(preview.getImageData(0, 0, width, height));
	return objects.map(({ id }) => {
		const mask = surface(width, height);
		const pixels = mask.createImageData(width, height);
		const offsets = [0, 1, -1, width, -width, 2, -2, width * 2, -width * 2];
		for (const dy of [width, -width]) offsets.push(dy + 1, dy - 1);
		for (let i = 0; i < labels.length; i++) {
			if (labels[i] !== id) continue;
			for (const offset of offsets) {
				pixels.data[(i + offset) * 4 + 3] = 255;
			}
		}
		mask.putImageData(pixels, 0, 0);
		return mask.canvas;
	});
}

function dimensions(photo: Photo, max: number) {
	const w = photo instanceof HTMLImageElement ? photo.naturalWidth : photo.width;
	const h = photo instanceof HTMLImageElement ? photo.naturalHeight : photo.height;
	const scale = Math.min(1, max / Math.max(w, h));
	return { width: Math.round(w * scale), height: Math.round(h * scale) };
}

export function traceObject(path: Path2D, { masks, width, height }: PreparedScene) {
	const scale = Math.min(1, 480 / Math.max(width, height));
	const mask = surface(Math.round(width * scale), Math.round(height * scale), true);
	mask.scale(scale, scale);
	mask.fill(path);
	function coverage() {
		const { width: w, height: h } = mask.canvas;
		const { data } = mask.getImageData(0, 0, w, h);
		let total = 0;
		for (let i = 3; i < data.length; i += 4) if (data[i]! > 127) total++;
		return total / (w * h);
	}
	// Reject accidental taps and keep enough background for the fill.
	for (const layer of masks) mask.drawImage(layer, 0, 0, width, height);
	if (coverage() > 0.92) return;
	mask.globalCompositeOperation = "destination-out";
	for (const layer of masks) mask.drawImage(layer, 0, 0, width, height);
	if (coverage() >= 0.001) return mask.canvas;
}

export function prepareScene(photo: Photo, masks = autoMasks(photo)) {
	const { width, height } = dimensions(photo, 1024);
	const plate = surface(width, height);
	plate.fillStyle = "#19151f";
	plate.fillRect(0, 0, width, height);
	plate.drawImage(photo, 0, 0, width, height);
	const parts: HTMLCanvasElement[] = [];
	// Cut nearest first so that a hand-drawn overlap can't duplicate a subject.
	for (let i = masks.length - 1; i >= 0; i--) {
		const mask = masks[i]!;
		const part = surface(width, height);
		part.drawImage(mask, 0, 0, width, height);
		part.globalCompositeOperation = "source-in";
		part.drawImage(plate.canvas, 0, 0);
		parts.unshift(part.canvas);
		plate.globalCompositeOperation = "destination-out";
		for (let y = -5; y <= 5; y += 5)
			for (let x = -5; x <= 5; x += 5) plate.drawImage(mask, x, y, width, height);
	}
	if (masks.length) fillHoles(plate);
	parts.unshift(plate.canvas);
	return composeScene(parts, masks);
}

export function composeScene(parts: HTMLCanvasElement[], masks = parts.slice(1)) {
	const { width, height } = parts[0]!;

	function draw(
		ctx: CanvasRenderingContext2D,
		progress: number,
		strength = 1,
		point: Point = { x: 0.5, y: 0.5 },
	) {
		const angle = progress * 2 * Math.PI;
		const pan = Math.sin(angle);
		const rise = Math.sin(angle * 2);
		const fit = Math.max(ctx.canvas.width / width, ctx.canvas.height / height);
		ctx.save();
		ctx.translate(
			(ctx.canvas.width - fit * width) * point.x,
			(ctx.canvas.height - fit * height) * point.y,
		);
		ctx.scale(fit, fit);
		// Extra coverage at the edges keeps a phone crop inside every plane.
		for (const [i, part] of parts.entries()) {
			const z = i / Math.max(1, masks.length);
			const x = (0.037 * z - 0.012) * pan;
			const y =
				i === 0 ? -0.003 * rise : 0.005 * z * rise - (0.01 + 0.014 * z) * Math.sin(angle + 2.3 * i);
			const zoom = 1 + strength * (0.031 + 0.033 * z + 0.005 * (1 - Math.cos(angle)));
			ctx.drawImage(
				part,
				(strength * x + (1 - zoom) / 2) * width,
				(strength * y + (1 - zoom) / 2) * height,
				width * zoom,
				height * zoom,
			);
		}
		ctx.restore();
	}
	function spread(ctx: CanvasRenderingContext2D, amount: number) {
		const { width: w, height: h } = ctx.canvas;
		ctx.clearRect(0, 0, w, h);
		const t = amount;
		const scale = Math.min(
			(w * (0.94 - 0.32 * t)) / (width + 0.54 * t * height),
			(h * (0.97 - 0.56 * t)) / (0.16 * t * width + (1 - 0.51 * t) * height),
		);
		for (const [index, part] of parts.entries()) {
			const rank = index / Math.max(masks.length, 1);
			const x = w * (0.5 - 0.165 * t);
			const y = h * (0.5 + (0.5 - rank) * 0.55 * t);
			ctx.save();
			ctx.translate(x, y);
			ctx.transform(scale, -scale * 0.16 * t, scale * 0.54 * t, scale * (1 - 0.51 * t), 0, 0);
			ctx.translate(-width / 2, -height / 2);
			ctx.beginPath();
			ctx.roundRect(0, 0, width, height, 22);
			ctx.clip();
			ctx.fillStyle = `rgba(255,255,255,${t * 0.064})`;
			ctx.fill();
			ctx.drawImage(part, 0, 0);
			ctx.strokeStyle = `rgba(255,255,255,${t * 0.56})`;
			ctx.lineWidth = 4 / scale;
			ctx.stroke();
			ctx.restore();
			if (t > 0.8) {
				const pin = x + scale * width * 0.37;
				const opacity = (t - 0.8) * 5;
				ctx.fillStyle = `rgba(255,238,200,${opacity})`;
				ctx.beginPath();
				ctx.arc(pin, y, 5, 0, Math.PI * 2);
				ctx.fill();
				ctx.globalAlpha = opacity * 0.62;
				ctx.fillRect(pin, y - 1, w * 0.717 - pin, 2);
				ctx.globalAlpha = 1;
			}
		}
	}
	return { width, height, parts, draw, spread, masks };
}

export type PreparedScene = ReturnType<typeof prepareScene>;
