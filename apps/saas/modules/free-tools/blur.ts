import { release, surface } from "./canvas";

export type Point = { x: number; y: number };
export type Shape = "brush" | "rectangle" | "ellipse" | "whole";
export type Effect = "blur" | "pixelate" | "cover";
export type Mark = {
	effect: Effect;
	shape: Shape;
	points: Point[];
	tapCenter?: Point;
	/** Blur outside a single subject selection, beneath all ordinary edits. */
	background?: true;
	strength: number;
	size: number;
};

// Size the oval against the shorter side, independent of the on-screen zoom.
// At an edge let the canvas clip it rather than moving its center off the face.
export function faceEllipse(center: Point, size: number, width: number, height: number) {
	const radius = (Math.min(width, height) * size) / 200;
	const dx = radius / width;
	const dy = (radius * 1.25) / height;
	return [
		{ x: center.x - dx, y: center.y - dy },
		{ x: center.x + dx, y: center.y + dy },
	];
}

// A conversion occupies one undo step but does not add another area to review.
export type Edit = Mark | { coverIndex: number | "all" };

export function isReviewArea(mark: Mark) {
	return !mark.background && mark.shape !== "whole";
}

export function resolveMarks(history: readonly Edit[], count: number) {
	const marks: Mark[] = [];
	let focusIndex = -1;
	for (const edit of history.slice(0, count)) {
		if ("coverIndex" in edit) {
			const indexes = edit.coverIndex === "all" ? marks.keys() : [edit.coverIndex];
			for (const index of indexes) {
				const mark = marks[index];
				if (mark && isReviewArea(mark)) marks[index] = { ...mark, effect: "cover" };
			}
		} else if (edit.background) {
			// Reposition the same clear window. Combining two inverted masks
			// would blur both subjects when the windows do not overlap.
			if (focusIndex === -1) focusIndex = marks.length;
			marks[focusIndex] = edit;
		} else marks.push(edit);
	}
	return marks;
}

// Pixel bounds include the brush radius and work for drags in either direction.
export function areaBounds(mark: Mark, width: number, height: number) {
	let left = width,
		right = 0,
		top = height,
		bottom = 0;
	for (const p of mark.points) {
		left = Math.min(left, p.x * width);
		right = Math.max(right, p.x * width);
		top = Math.min(top, p.y * height);
		bottom = Math.max(bottom, p.y * height);
	}
	const radius =
		mark.shape === "brush" ? Math.max(0.5, (Math.min(width, height) * mark.size) / 200) : 0;
	return {
		left: Math.max(0, left - radius),
		right: Math.min(width, right + radius),
		top: Math.max(0, top - radius),
		bottom: Math.min(height, bottom + radius),
	};
}

export const sampleMark: Mark = {
	effect: "blur",
	shape: "ellipse",
	size: 12,
	strength: 65,
	points: [
		{ x: 0.298, y: 0.257 },
		{ x: 0.58, y: 0.74 },
	],
};

export function clamp(value: number) {
	return Math.min(1, Math.max(0, value));
}

// Three passes of a separable box filter approximate a Gaussian on browsers
// without CanvasRenderingContext2D.filter. Clamp samples at the image edges.
function boxBlur(
	input: Uint8ClampedArray,
	output: Uint8ClampedArray,
	length: number,
	count: number,
	stride: number,
	step: number,
	radius: number,
) {
	const divisor = radius * 2 + 1;
	for (let line = 0; line < count; line++) {
		for (let channel = 0; channel < 4; channel++) {
			const base = line * step + channel;
			let total = 0;
			for (let i = -radius; i <= radius; i++)
				total += input[base + Math.min(length - 1, Math.max(0, i)) * stride]!;
			for (let i = 0; i < length; i++) {
				output[base + i * stride] = total / divisor;
				total +=
					input[base + Math.min(length - 1, i + radius + 1) * stride]! -
					input[base + Math.max(0, i - radius) * stride]!;
			}
		}
	}
}

function softwareBlur(ctx: CanvasRenderingContext2D, radius: number) {
	const { width, height } = ctx.canvas;
	const pixels = ctx.getImageData(0, 0, width, height);
	const temp = new Uint8ClampedArray(pixels.data.length);
	for (let i = 0; i < 3; i++) {
		boxBlur(pixels.data, temp, width, height, 4, width * 4, radius);
		boxBlur(temp, pixels.data, height, width, width * 4, 4, radius);
	}
	ctx.putImageData(pixels, 0, 0);
}

function buildEffect(source: HTMLCanvasElement, mark: Mark) {
	const { width, height } = source;
	const scale = Math.min(width, height);
	const out = surface(width, height);
	if (mark.effect === "pixelate") {
		const block = Math.max(2, Math.round((scale * mark.strength) / 1600));
		const tiny = surface(
			Math.max(1, Math.round(width / block)),
			Math.max(1, Math.round(height / block)),
		);
		tiny.imageSmoothingQuality = "high";
		tiny.drawImage(source, 0, 0, tiny.canvas.width, tiny.canvas.height);
		out.imageSmoothingEnabled = false;
		out.drawImage(tiny.canvas, 0, 0, width, height);
		release(tiny.canvas);
	} else {
		const radius = Math.max(1, Math.round((scale * mark.strength) / 2400));
		// A large blur needs little source detail. Keep the extra work surface
		// bounded even when the output is a full-resolution phone photo.
		const ratio = Math.min(1, 14 / radius, 1600 / Math.max(width, height));
		const w = Math.max(1, Math.round(width * ratio));
		const h = Math.max(1, Math.round(height * ratio));
		const native = typeof out.filter === "string";
		const pad = native ? Math.ceil(4 * radius * ratio) : 0;
		const copy = surface(w + 2 * pad, h + 2 * pad, !native);
		try {
			copy.drawImage(source, pad, pad, w, h);
			if (native) {
				// Extend edge pixels. A filter drawing into transparency would
				// otherwise reveal the original underneath at the photo border.
				copy.drawImage(copy.canvas, pad, pad, w, 1, pad, 0, w, pad);
				copy.drawImage(copy.canvas, pad, pad + h - 1, w, 1, pad, pad + h, w, pad);
				const full = copy.canvas.height;
				copy.drawImage(copy.canvas, pad, 0, 1, full, 0, 0, pad, full);
				copy.drawImage(copy.canvas, pad + w - 1, 0, 1, full, pad + w, 0, pad, full);
				out.filter = `blur(${radius}px)`;
			} else {
				softwareBlur(copy, Math.max(1, Math.round(radius * ratio)));
			}
			out.drawImage(
				copy.canvas,
				(-pad * width) / w,
				(-pad * height) / h,
				(copy.canvas.width * width) / w,
				(copy.canvas.height * height) / h,
			);
		} finally {
			release(copy.canvas);
		}
	}
	return out.canvas;
}

function paint(ctx: CanvasRenderingContext2D, mark: Mark, fill: string | CanvasPattern) {
	const { width, height } = ctx.canvas;
	if (mark.shape === "whole") {
		ctx.fillStyle = fill;
		ctx.fillRect(0, 0, width, height);
		return;
	}
	const start = mark.points[0]!;
	const end = mark.points[mark.points.length - 1]!;
	const x = start.x * width,
		y = start.y * height;
	const w = (end.x - start.x) * width,
		h = (end.y - start.y) * height;
	ctx.beginPath();
	if (mark.shape === "brush") {
		ctx.strokeStyle = fill;
		ctx.lineCap = ctx.lineJoin = "round";
		ctx.lineWidth = Math.max(1, (Math.min(width, height) * mark.size) / 100);
		ctx.moveTo(x, y);
		if (mark.points.length === 1) ctx.lineTo(x + 0.01, y);
		for (const point of mark.points) ctx.lineTo(point.x * width, point.y * height);
		ctx.stroke();
	} else {
		ctx.fillStyle = fill;
		if (mark.shape === "ellipse")
			ctx.ellipse(x + w / 2, y + h / 2, Math.abs(w / 2), Math.abs(h / 2), 0, 0, Math.PI * 2);
		else ctx.rect(x, y, w, h);
		if (mark.background) {
			ctx.rect(0, 0, width, height);
			ctx.fill("evenodd");
		} else ctx.fill();
	}
}

// Cut the sharp center out of the blurred background, then put the original
// behind it. The output itself serves as the mask, leaving the cache intact.
function paintSoftFocus(
	ctx: CanvasRenderingContext2D,
	source: HTMLCanvasElement,
	blurred: HTMLCanvasElement,
	mark: Mark,
) {
	const [a, b] = mark.points;
	if (!a || !b) return;
	const { width, height } = source;
	const rx = (Math.abs(b.x - a.x) * width) / 2;
	const ry = (Math.abs(b.y - a.y) * height) / 2;
	if (rx < 0.5 || ry < 0.5) return;
	ctx.save();
	try {
		ctx.globalCompositeOperation = "copy";
		ctx.drawImage(blurred, 0, 0);
		ctx.translate(((a.x + b.x) * width) / 2, ((a.y + b.y) * height) / 2);
		ctx.scale(rx, ry);
		// The same normalized feather applies to the preview and the full PNG.
		const fade = ctx.createRadialGradient(0, 0, 0.85, 0, 0, 1.32);
		fade.addColorStop(0, "#000");
		fade.addColorStop(0.2, "rgba(0,0,0,0.9)");
		fade.addColorStop(0.8, "rgba(0,0,0,0.1)");
		fade.addColorStop(1, "transparent");
		ctx.globalCompositeOperation = "destination-out";
		ctx.fillStyle = fade;
		ctx.fillRect(-1.32, -1.32, 2.64, 2.64);
		ctx.resetTransform();
		ctx.globalCompositeOperation = "destination-over";
		ctx.drawImage(source, 0, 0);
	} finally {
		ctx.restore();
	}
}

// One cached effect per renderer. Store normalized strokes, never a full-size
// bitmap for each undo step. Export replays them on the original pixel grid.
export function photoRenderer(source: HTMLCanvasElement, target: HTMLCanvasElement) {
	const ctx = target.getContext("2d")!;
	let layer: HTMLCanvasElement | undefined;
	let snapshot: HTMLCanvasElement | undefined;
	let lastKey = "";
	return {
		draw(marks: readonly Mark[], stroke?: Mark) {
			// A moved focus area must recover the original pixels underneath
			// the previous background blur. Other strokes can reuse the preview.
			const overlay = stroke?.background ? undefined : stroke;
			// During a stroke, reuse the committed preview. Recomputing every
			// previous blur on every pointer move makes mixed edits stutter.
			if (overlay && !snapshot) {
				const copy = surface(target.width, target.height);
				copy.drawImage(target, 0, 0);
				snapshot = copy.canvas;
			} else if (!overlay && snapshot) {
				release(snapshot);
				snapshot = undefined;
			}
			ctx.clearRect(0, 0, target.width, target.height);
			ctx.drawImage(snapshot ?? source, 0, 0);
			const focus = stroke?.background ? stroke : marks.find((mark) => mark.background);
			const edits = overlay
				? [overlay]
				: focus
					? [focus, ...marks.filter((m) => !m.background)]
					: marks;
			for (const mark of edits) {
				if (mark.effect === "cover") continue;
				const key = mark.effect + mark.strength;
				if (!layer || key !== lastKey) {
					if (layer) release(layer);
					layer = buildEffect(source, mark);
					lastKey = key;
				}
				if (mark.background && mark.shape === "ellipse" && mark.effect === "blur") {
					paintSoftFocus(ctx, source, layer, mark);
					continue;
				}
				const pattern = ctx.createPattern(layer, "no-repeat");
				if (!pattern) throw new Error("Image effect unavailable");
				paint(ctx, mark, pattern);
			}
			// A later blur or pixelation must not reveal covered text.
			for (const mark of marks) {
				if (mark.effect === "cover") paint(ctx, mark, "#12121a");
			}
			if (stroke?.effect === "cover") paint(ctx, stroke, "#12121a");
			ctx.fillStyle = ctx.strokeStyle = "#000";
		},
		dispose() {
			if (layer) release(layer);
			if (snapshot) release(snapshot);
			layer = undefined;
			snapshot = undefined;
		},
	};
}
