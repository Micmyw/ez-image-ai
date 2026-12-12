import { expect, it } from "vitest";

import { findRegions } from "./motion-regions";

function regions(squares: number[]) {
	const width = 360,
		height = 160;
	const data = new Uint8ClampedArray(width * height * 4).fill(255);
	squares.forEach((side, index) => {
		for (let y = 50; y < 50 + side; y++) {
			const start = 4 * (y * width + 15 + 55 * index);
			data.fill(0, start, start + side * 4);
		}
	});
	return findRegions({ data, width, height });
}

it("leaves a flat background and small specks alone", () => {
	expect(regions([]).objects).toEqual([]);
	expect(regions([2, 3, 5]).objects).toEqual([]);
});
it("keeps at most four separate cutouts, largest in front", () => {
	const { labels, objects } = regions([42, 28, 35, 24, 30, 38]);
	expect(objects.map(({ id }) => id)).toEqual(
		[4, 2, 5, 0].map((i) => labels[60 * 360 + 25 + 55 * i]),
	);
});
