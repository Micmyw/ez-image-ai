import { describe, expect, it } from "vitest";

import { readReferenceLook, sampleReferenceLook } from "./reference-look";

function sample(width: number, pixels: number[][]) {
	return sampleReferenceLook({
		width,
		height: pixels.length / width,
		data: new Uint8ClampedArray(pixels.flat()),
	});
}

const black = [0, 0, 0, 255];
const white = [255, 255, 255, 255];
const clear = [0, 0, 0, 0];

describe("local reference sampling", () => {
	it("keeps swatches in brightness order and ignores invisible pixels", () => {
		const look = sample(2, [clear, [0, 255, 0, 255], [255, 0, 0, 255], [0, 0, 255, 255]]);
		expect(look.colors).toEqual(["#0000ff", "#ff0000", "#00ff00"]);
		expect(() => sample(1, [clear])).toThrow(/transparent/);
	});

	it("does not invent more colors or a gradient for a flat image", () => {
		const look = sample(2, [white, white, clear, clear]);
		expect(look.colors).toEqual(["#ffffff"]);
		expect(look.label).toBe("Bright · soft contrast");
		expect(look.brighterSide).toBeNull();
		expect(sample(3, [black, white, black]).brighterSide).toBeNull();
	});

	it("uses at most five samples and describes the stronger brightness trend", () => {
		const ramp = [0, 32, 64, 96, 128, 160, 192, 224].map((value) => [value, value, value, 255]);
		const look = sample(8, ramp);
		expect(look.colors).toHaveLength(5);
		expect(look.brighterSide).toBe("right");
		expect(sample(2, [white, white, black, black]).brighterSide).toBe("top");
		expect(sample(2, [black, black, black, [255, 255, 255, 1]]).tone).toBe("Dark");
	});

	it("rejects false JPGs before decoding and preserves cancellation", async () => {
		const file = new File(["<svg>untrusted</svg>"], "image.jpg", { type: "image/jpeg" });
		const controller = new AbortController();
		await expect(readReferenceLook(file, controller.signal)).rejects.toThrow(/still JPG/);
		const pending = readReferenceLook(file, controller.signal);
		controller.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		await expect(readReferenceLook(file, controller.signal)).rejects.toMatchObject({
			name: "AbortError",
		});
	});
});
