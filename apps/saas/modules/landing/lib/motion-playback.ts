export const LOOP_MS = 2000;
export const FRAMES = 60;
export const prefersStill = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// Use the same 30 fps timeline on the homepage, in the editor and when recording.
export function playLoop(
	draw: (progress: number) => void,
	position: number,
	stop: () => void,
	limit = Infinity,
) {
	const start = performance.now() - (position % 1) * LOOP_MS;
	const loops = prefersStill() ? 1 : limit;
	let frame: number;
	let last = -1;
	function tick(now: number) {
		const progress = Math.max(0, (now - start) / LOOP_MS);
		if (progress >= loops) {
			draw(0);
			stop();
			return;
		}
		const index = Math.floor(progress * FRAMES);
		if (index !== last) draw((index % FRAMES) / FRAMES);
		last = index;
		frame = requestAnimationFrame(tick);
	}
	frame = requestAnimationFrame(tick);
	return () => cancelAnimationFrame(frame);
}
