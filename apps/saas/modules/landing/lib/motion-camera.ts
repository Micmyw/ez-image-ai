import { FRAMES, LOOP_MS } from "./motion-playback";

export type CameraMove = "push" | "glide" | "rise";
export type Point = { x: number; y: number };

export function outputSize(photo: ImageBitmap, phone: boolean) {
	const width = phone ? Math.min(photo.width, photo.height / 2) : photo.width;
	const height = phone ? width * 2 : photo.height;
	const scale = Math.min(1024 / Math.max(width, height), 1);
	const even = (v: number) => Math.max(2, 2 * Math.floor((v * scale) / 2));
	return { width: even(width), height: phone ? even(width) * 2 : even(height) };
}

// A cosine eases to rest at both ends, so repeating the file doesn't introduce a jump.
export function cameraFrame(
	canvas: HTMLCanvasElement,
	photo: ImageBitmap,
	move: CameraMove,
	point: Point,
	progress: number,
) {
	const wave = (1 - Math.cos(progress * 2 * Math.PI)) / 2;
	const zoom = move === "push" ? 1 + 0.115 * wave : 1.115;
	const { width, height } = canvas;
	const fitW = Math.min(photo.width, (photo.height * width) / height);
	const fitH = Math.min(photo.height, (photo.width * height) / width);
	const w = fitW / zoom,
		h = fitH / zoom;
	const x = (photo.width - fitW) * point.x + (fitW - w) * (move === "glide" ? wave : point.x);
	const y = (photo.height - fitH) * point.y + (fitH - h) * (move === "rise" ? 1 - wave : point.y);
	const ctx = canvas.getContext("2d")!;
	ctx.fillStyle = "#17141c";
	ctx.fillRect(0, 0, width, height);
	ctx.drawImage(photo, x, y, w, h, 0, 0, width, height);
}

export function recordingType() {
	if (
		typeof HTMLCanvasElement.prototype.captureStream !== "function" ||
		!window.MediaRecorder?.isTypeSupported
	)
		return;
	return ["video/mp4;codecs=avc1.42E01F", "video/mp4", "video/webm;codecs=vp9", "video/webm"].find(
		(type) => MediaRecorder.isTypeSupported(type),
	);
}

let readyCodec: string | undefined;

export function recordLoop(
	canvas: HTMLCanvasElement,
	mimeType: string,
	draw: (progress: number) => void,
	signal: AbortSignal,
) {
	return new Promise<Blob>((resolve, reject) => {
		// Pace draws in one place. A second 30 Hz sampling clock can miss adjacent frames.
		const stream = canvas.captureStream();
		const options = { mimeType, videoBitsPerSecond: 4500000 };
		const chunks: Blob[] = [];
		let frame = 0;
		let recorder: MediaRecorder | undefined;
		let finished = false;
		const cleanup = () => {
			cancelAnimationFrame(frame);
			clearTimeout(timeout);
			signal.removeEventListener("abort", fail);
			stream.getTracks().forEach((track) => track.stop());
		};
		function fail() {
			cleanup();
			if (recorder && recorder.state !== "inactive") recorder.stop();
			reject(new Error("Video recording interrupted"));
		}
		const timeout = setTimeout(fail, LOOP_MS + 4000);
		signal.addEventListener("abort", fail, { once: true });
		function beginRecording() {
			if (signal.aborted) return;
			const capture = new MediaRecorder(stream, options);
			recorder = capture;
			capture.ondataavailable = (event) => {
				if (event.data.size) chunks.push(event.data);
			};
			capture.onerror = fail;
			capture.onstop = () => {
				cleanup();
				if (!finished || !chunks.length) return reject(new Error("Incomplete video"));
				resolve(new Blob(chunks, { type: capture.mimeType.split(";")[0] }));
			};
			draw(0);
			capture.start();
			const start = performance.now();
			let lastFrame = 0;
			function tick(now: number) {
				const progress = Math.max(0, (now - start) / LOOP_MS);
				const index = Math.floor(progress * FRAMES);
				if (index > lastFrame && index < FRAMES) {
					draw(index / FRAMES);
					lastFrame = index;
				}
				if (progress < 1) frame = requestAnimationFrame(tick);
				else if (capture.state === "recording") {
					finished = true;
					capture.stop();
				}
			}
			frame = requestAnimationFrame(tick);
		}

		try {
			if (readyCodec === mimeType) {
				beginRecording();
				return;
			}
			// On a cold encoder the first few frames can queue up and the next
			// half second can disappear. Flush a still frame before timing the loop.
			const warmup = new MediaRecorder(stream, options);
			recorder = warmup;
			warmup.onerror = fail;
			warmup.onstart = () => {
				if (warmup.state === "recording") warmup.stop();
			};
			warmup.onstop = () => {
				if (signal.aborted || !stream.active) return;
				readyCodec = mimeType;
				try {
					beginRecording();
				} catch {
					fail();
				}
			};
			warmup.start();
			draw(0);
		} catch {
			fail();
		}
	});
}
