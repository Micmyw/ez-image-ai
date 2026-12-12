// Work on a small RGB preview. Connected contours are a good fit for
// separated objects on a simple backdrop. An open outline can be drawn by hand.
export const MAX_OBJECTS = 4;

export function findRegions({
	data,
	width: w,
	height: h,
}: Pick<ImageData, "data" | "width" | "height">) {
	const count = w * h;
	const labels = new Int32Array(count);
	const queue = new Int32Array(count);
	let tail = 0;
	function add(i: number, id: number) {
		if (labels[i] === 0) {
			labels[i] = id;
			queue[tail++] = i;
		}
	}
	function fill(id: number) {
		for (let cursor = 0; cursor < tail; cursor++) {
			const i = queue[cursor]!;
			if (i % w) add(i - 1, id);
			if (i % w < w - 1) add(i + 1, id);
			add(i - w, id);
			add(i + w, id);
		}
	}

	for (let i = 0; i < count; i++) {
		if (i < w || i >= count - w || i % w === 0 || i % w === w - 1) {
			add(i, 1);
			continue;
		}
		let contrast = 0;
		for (let c = i * 4; c < i * 4 + 3; c++) {
			const dx = data[c + 4]! - data[c - 4]!;
			const dy = data[c + w * 4]! - data[c - w * 4]!;
			contrast += dx * dx + dy * dy;
		}
		if (contrast > 3 * 14 ** 2) labels[i] = -1;
	}

	// Close tiny gaps before flooding from the outer border. Shrink the
	// remaining regions to break thin bridges between adjacent objects.
	function expand(label: number, radius: number) {
		const before = labels.slice();
		for (let i = w; i < count - w; i++) {
			if (before[i] !== 0) continue;
			for (let d = 1; d <= radius; d++) {
				if (
					before[i - d] === label ||
					before[i + d] === label ||
					before[i - d * w] === label ||
					before[i + d * w] === label
				) {
					labels[i] = label;
					break;
				}
			}
		}
	}
	expand(-1, 1);
	fill(1);
	for (let i = 0; i < count; i++) if (labels[i] === -1) labels[i] = 0;
	expand(1, 3);
	const objects = [];
	let id = 1;
	for (let index = 0; index < count; index++) {
		if (labels[index]) continue;
		tail = 0;
		add(index, ++id);
		fill(id);
		if (tail < count * 0.008 || tail > count * 0.67) continue;
		let left = w,
			top = h,
			right = 0,
			bottom = 0;
		for (let j = 0; j < tail; j++) {
			const x = queue[j]! % w,
				y = Math.floor(queue[j]! / w);
			left = Math.min(left, x);
			right = Math.max(right, x);
			top = Math.min(top, y);
			bottom = Math.max(bottom, y);
		}
		// A textured border or a sparse web of edges is usually scenery.
		const span = (right - left + 1) * (bottom - top + 1);
		if (
			tail < span * 0.31 ||
			(right - left > w * 0.9 && tail < span * 0.5) ||
			bottom - top > h * 0.94
		)
			continue;
		objects.push({ id, size: tail });
	}
	return {
		labels,
		objects: objects
			.sort((a, b) => b.size - a.size)
			.slice(0, MAX_OBJECTS)
			.reverse(),
	};
}
