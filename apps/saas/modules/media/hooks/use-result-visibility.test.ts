import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useResultVisibility } from "./use-result-visibility";

const journey = vi.hoisted(() => vi.fn());
let unmount: () => void;
let intersect: (ratio: number) => void;
const observe = vi.fn();
const disconnect = vi.fn();

vi.mock("@shared/lib/generation-journey", () => ({ trackJourneyResultVisible: journey }));
vi.mock("react", () => ({
	useCallback: (fn: unknown) => fn,
	useState: () => [undefined, vi.fn()],
	useRef: () => ({ current: undefined }),
	useLayoutEffect: (setup: () => () => void) => {
		unmount = setup();
	},
}));

function photo() {
	return {
		naturalWidth: 512,
		isConnected: true,
		checkVisibility: vi.fn(() => true),
		decode: vi.fn(async () => {}),
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			observe = observe;
			disconnect = disconnect;
			constructor(callback: IntersectionObserverCallback) {
				intersect = (intersectionRatio) =>
					callback(
						[{ isIntersecting: true, intersectionRatio } as IntersectionObserverEntry],
						this as unknown as IntersectionObserver,
					);
			}
		},
	);
});
afterEach(() => {
	unmount();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("approved image visibility", () => {
	it("decodes a cached preview even if the load event was missed and ignores its duplicate", async () => {
		const reveal = vi.fn();
		const visible = vi.fn();
		const result = useResultVisibility("job", "asset", reveal, visible);
		const image = { ...photo(), complete: true };
		const target = image as unknown as HTMLImageElement;
		result.previewRef(target);
		await Promise.resolve();
		expect(image.decode).toHaveBeenCalledOnce();
		result.loaded(target);
		await Promise.resolve();
		expect(image.decode).toHaveBeenCalledOnce();
		expect(reveal).toHaveBeenCalledExactlyOnceWith(image);
		expect(visible).not.toHaveBeenCalled();
		intersect(1);
		expect(visible).toHaveBeenCalledExactlyOnceWith("job");
	});
	it("ignores broken, replaced and undecodable cached previews", async () => {
		const visible = vi.fn();
		const result = useResultVisibility("job", "asset", undefined, visible);
		const replaced = { ...photo(), complete: true };
		const broken = { ...photo(), complete: true, naturalWidth: 0 };
		const failed = { ...photo(), complete: true, decode: vi.fn().mockRejectedValue(new Error()) };
		result.previewRef(replaced as unknown as HTMLImageElement)?.();
		result.previewRef(broken as unknown as HTMLImageElement);
		result.previewRef(failed as unknown as HTMLImageElement);
		await Promise.resolve();
		await Promise.resolve();
		expect(replaced.decode).not.toHaveBeenCalled();
		expect(broken.decode).not.toHaveBeenCalled();
		expect(failed.decode).toHaveBeenCalledOnce();
		expect(observe).not.toHaveBeenCalled();
		expect(visible).not.toHaveBeenCalled();
	});
	it("brings a slow response into view without counting a partial image or starting another decode", () => {
		vi.useFakeTimers();
		const reveal = vi.fn();
		const seen = vi.fn();
		const result = useResultVisibility("job", "asset", reveal, seen);
		const image = { ...photo(), complete: false, naturalWidth: 0 };
		const release = result.previewRef(image as unknown as HTMLImageElement);
		vi.advanceTimersByTime(500);
		expect(reveal).not.toHaveBeenCalled();
		image.naturalWidth = 1536;
		vi.advanceTimersByTime(600);
		expect(reveal).toHaveBeenCalledExactlyOnceWith(image);
		expect(image.decode).not.toHaveBeenCalled();
		expect(observe).not.toHaveBeenCalled();
		expect(journey).not.toHaveBeenCalled();
		expect(seen).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
		release?.();
	});
	it("stops for quick, replaced or stalled images and ignores restored jobs", () => {
		vi.useFakeTimers();
		const reveal = vi.fn();
		const result = useResultVisibility("job", "asset", reveal, vi.fn());
		const pending = { ...photo(), complete: false };
		const preview = pending as unknown as HTMLImageElement;
		useResultVisibility("restored", "asset", undefined, vi.fn()).previewRef(preview);
		result.previewRef(preview)?.();
		expect(vi.getTimerCount()).toBe(0);
		result.previewRef(preview);
		pending.complete = true;
		vi.advanceTimersByTime(500);
		expect(vi.getTimerCount()).toBe(0);
		result.previewRef(Object.assign(preview, { complete: false, naturalWidth: 0 }));
		vi.advanceTimersByTime(6_000);
		expect(vi.getTimerCount()).toBe(0);
		expect(reveal).not.toHaveBeenCalled();
	});
	it("reveals immediately and counts only a decoded, visible result once", async () => {
		const reveal = vi.fn();
		const seen = vi.fn();
		const result = useResultVisibility("job", "asset", reveal, seen);
		const image = photo();
		result.loaded(image as unknown as HTMLImageElement);
		expect(reveal).toHaveBeenCalledExactlyOnceWith(image);
		expect(observe).not.toHaveBeenCalled();
		await Promise.resolve();
		expect(observe).toHaveBeenCalledExactlyOnceWith(image);
		intersect(0);
		Object.assign(document, { visibilityState: "hidden" });
		intersect(1);
		expect(journey).not.toHaveBeenCalled();
		Object.assign(document, { visibilityState: "visible" });
		document.dispatchEvent(new Event("visibilitychange"));
		intersect(1);
		expect(seen).toHaveBeenCalledExactlyOnceWith("job");
		expect(journey).toHaveBeenCalledExactlyOnceWith("job");
		expect(disconnect).toHaveBeenCalledOnce();
	});

	it("unlocks result actions once on browsers without checkVisibility", async () => {
		const seen = vi.fn();
		const result = useResultVisibility("job", "asset", undefined, seen);
		const parent = { parentElement: null };
		const image = {
			...photo(),
			checkVisibility: undefined,
			parentElement: parent,
			getBoundingClientRect: () => ({ width: 320, height: 240 }),
		};
		const style = vi.fn(() => ({ visibility: "visible", opacity: "1", display: "block" }));
		vi.stubGlobal("getComputedStyle", style);
		result.loaded(image as unknown as HTMLImageElement);
		await Promise.resolve();
		intersect(0.009);
		expect(style).not.toHaveBeenCalled();
		expect(seen).not.toHaveBeenCalled();
		intersect(0.01);
		intersect(1);
		expect(seen).toHaveBeenCalledExactlyOnceWith("job");
		expect(journey).toHaveBeenCalledExactlyOnceWith("job");
	});

	it.each(["zero-size", "hidden", "transparent-parent", "skipped-parent"])(
		"does not count a %s result without checkVisibility",
		async (reason) => {
			const seen = vi.fn();
			const result = useResultVisibility("job", "asset", undefined, seen);
			const parent = { parentElement: null };
			const image = {
				...photo(),
				checkVisibility: undefined,
				parentElement: parent,
				getBoundingClientRect: () => ({ width: reason === "zero-size" ? 0 : 320, height: 240 }),
			};
			vi.stubGlobal("getComputedStyle", (node: unknown) => ({
				visibility: node === image && reason === "hidden" ? "hidden" : "visible",
				opacity: node === parent && reason === "transparent-parent" ? "0" : "1",
				contentVisibility: node === parent && reason === "skipped-parent" ? "hidden" : "visible",
			}));
			result.loaded(image as unknown as HTMLImageElement);
			await Promise.resolve();
			intersect(1);
			expect(seen).not.toHaveBeenCalled();
			expect(journey).not.toHaveBeenCalled();
		},
	);

	it("respects a native hidden verdict even when the image intersects", async () => {
		const seen = vi.fn();
		const result = useResultVisibility("job", "asset", undefined, seen);
		const image = { ...photo(), checkVisibility: () => false };
		result.loaded(image as unknown as HTMLImageElement);
		await Promise.resolve();
		intersect(1);
		expect(seen).not.toHaveBeenCalled();
		expect(journey).not.toHaveBeenCalled();
	});

	it("ignores replaced or unmounted previews while decoding", async () => {
		const result = useResultVisibility("job", "asset", undefined, vi.fn());
		result.loaded(photo() as unknown as HTMLImageElement);
		const replacement = photo();
		result.loaded(replacement as unknown as HTMLImageElement);
		await Promise.resolve();
		expect(observe).toHaveBeenCalledExactlyOnceWith(replacement);
		unmount();
		intersect(1);
		expect(journey).not.toHaveBeenCalled();
	});
});
