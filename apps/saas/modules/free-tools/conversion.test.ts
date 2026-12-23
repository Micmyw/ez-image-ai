import { beforeEach, describe, expect, it, vi } from "vitest";

import { readPhoto, surface } from "./canvas";
import { processPhoto } from "./compress";

vi.mock("./canvas", async (original) => ({
	...(await original<typeof import("./canvas")>()),
	readPhoto: vi.fn(),
	surface: vi.fn(),
}));

// The browser tests inspect the encoded pixels. These stubs track which canvas
// was mutated, and deliberately return more bytes than the original.
function canvas(width: number, height: number) {
	return {
		width,
		height,
		toBlob: vi.fn((done: BlobCallback, type: string) => done(new Blob(["encoded"], { type }))),
	} as unknown as HTMLCanvasElement;
}

function mockContext(width: number, height: number) {
	return {
		canvas: canvas(width, height),
		fillStyle: "",
		resetTransform: vi.fn(),
		setTransform: vi.fn(),
		fillRect: vi.fn(),
		drawImage: vi.fn(),
	};
}

function firstSurface() {
	return vi.mocked(surface).mock.results[0]!.value as unknown as ReturnType<typeof mockContext>;
}

const signal = new AbortController().signal;
const settings = { quality: 100, targetKB: null };

describe("photo conversion", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(surface).mockImplementation(
			(width, height) => mockContext(width, height) as unknown as CanvasRenderingContext2D,
		);
	});

	it("applies the JPG background only to a work surface and reuses the pristine HEIC for PNG and WebP", async () => {
		const file = new File(["a"], "camera.heic");
		const source = canvas(960, 540);
		const cache = { current: source };
		const jpg = await processPhoto(file, "heic", settings, signal, cache);
		expect(jpg.name).toBe("camera.jpg");
		const ctx = firstSurface();
		expect(ctx.fillStyle).toBe("white");
		expect(ctx.fillRect).toHaveBeenCalledBefore(ctx.drawImage);
		expect(ctx.drawImage).toHaveBeenCalledWith(source, 0, 0, 960, 540);
		for (const format of ["image/png", "image/webp"] as const) {
			const converted = await processPhoto(file, "heic", { ...settings, format }, signal, cache);
			expect(converted.blob.type).toBe(format);
			expect(converted.keptOriginal).toBe(false);
		}
		expect(surface).toHaveBeenCalledTimes(1);
		expect(source.width).toBe(960);
	});

	it("limits the rotated output, then applies the byte target to those pixels", async () => {
		const source = canvas(960, 540);
		const result = await processPhoto(
			new File(["a"], "camera.heif"),
			"heic",
			{
				...settings,
				maxHeight: 480,
				targetKB: 1,
				format: "image/webp",
			},
			signal,
			{ current: source },
			1,
		);
		expect(result).toMatchObject({
			width: 270,
			height: 480,
			resizedFrom: { width: 540, height: 960 },
			name: "camera.webp",
			keptOriginal: false,
			missedTarget: false,
		});
		const ctx = firstSurface();
		expect(ctx.setTransform).toHaveBeenCalledWith(0, 1, -1, 0, 270, 0);
		expect(ctx.drawImage).toHaveBeenCalledWith(source, 0, 0, 480, 270);
	});

	it("cannot substitute a smaller original for an explicitly resized file or another format", async () => {
		const file = new File(["x"], "icon.png", { type: "image/png" });
		vi.mocked(readPhoto).mockImplementation(async () => ({
			canvas: canvas(800, 400),
			type: "image/png" as const,
		}));
		const resized = await processPhoto(file, "compress", { ...settings, maxWidth: 400 }, signal);
		expect(resized).toMatchObject({ width: 400, height: 200, keptOriginal: false });
		const converted = await processPhoto(
			file,
			"compress",
			{ ...settings, format: "image/jpeg", targetKB: 50 },
			signal,
		);
		expect(converted.keptOriginal).toBe(false);
		expect(converted.blob.type).toBe("image/jpeg");
		const original = await processPhoto(file, "compress", { ...settings, targetKB: 50 }, signal);
		expect(original.blob).toBe(file);
	});
});
