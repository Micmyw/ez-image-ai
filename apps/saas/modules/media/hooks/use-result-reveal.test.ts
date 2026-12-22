import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let unmount: () => void;
vi.mock("react", () => ({
	useCallback: (fn: unknown) => fn,
	useRef: (current: unknown) => ({ current }),
	useEffect: (effect: () => () => void) => {
		unmount = effect();
	},
}));

import { useResultReveal } from "./use-result-reveal";

const image = (top: number) =>
	({
		naturalWidth: 1024,
		isConnected: true,
		getBoundingClientRect: () => ({ top, bottom: top + 300, height: 300, left: 10, right: 380 }),
	}) as HTMLImageElement;

beforeEach(() => {
	vi.stubGlobal("Node", EventTarget);
	vi.stubGlobal("getComputedStyle", () => ({ position: "sticky" }));
	vi.stubGlobal(
		"window",
		Object.assign(new EventTarget(), { innerHeight: 800, scrollBy: vi.fn() }),
	);
	vi.stubGlobal(
		"document",
		Object.assign(new EventTarget(), {
			visibilityState: "visible",
			querySelector: (selector: string) => ({
				getBoundingClientRect: () =>
					selector === "[data-consent-banner]"
						? { top: 600, height: 188, left: 12, right: 378 }
						: { height: 64 },
			}),
		}),
	);
});
afterEach(() => {
	unmount();
	vi.unstubAllGlobals();
});

describe("first approved result", () => {
	it("focuses the submitted prompt notice once and leaves later edits undisturbed", () => {
		const focus = vi.fn();
		const notice = Object.assign(image(850), { focus });
		const reveal = useResultReveal(true);
		reveal.revealNotice(notice);
		expect(focus).not.toHaveBeenCalled();
		reveal.start();
		reveal.revealNotice(null);
		reveal.revealNotice(notice);
		reveal.revealNotice(notice);
		reveal.start();
		document.dispatchEvent(new Event("input"));
		reveal.revealNotice(notice);
		expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
		expect(window.scrollBy).toHaveBeenCalledOnce();
	});
	it("reveals the rejection reason once for an active click, never after the user moves away", () => {
		const notice = {
			isConnected: true,
			getBoundingClientRect: () => image(850).getBoundingClientRect(),
		} as HTMLElement;
		const reveal = useResultReveal(true);
		reveal.start();
		reveal.reveal(null);
		reveal.reveal(notice);
		reveal.reveal(notice);
		reveal.start();
		document.dispatchEvent(new Event("wheel"));
		reveal.reveal(notice);
		expect(window.scrollBy).toHaveBeenCalledExactlyOnceWith({ top: 668, behavior: "instant" });
	});
	it("ignores restored results and follows one new result between the header and notice", () => {
		const reveal = useResultReveal(true);
		reveal.reveal(image(1000));
		expect(window.scrollBy).not.toHaveBeenCalled();
		reveal.start();
		reveal.reveal(image(450));
		reveal.reveal(image(1100));
		expect(window.scrollBy).toHaveBeenCalledExactlyOnceWith({ top: 268, behavior: "instant" });
	});
	it("keeps the viewport still if the image already fits, including on a later reload", () => {
		const reveal = useResultReveal(true);
		reveal.start();
		reveal.reveal(image(80));
		reveal.reveal(image(1100));
		expect(window.scrollBy).not.toHaveBeenCalled();
	});
	it("leaves room only for overlays when the navigation stylesheet failed to load", () => {
		vi.stubGlobal("getComputedStyle", () => ({ position: "static" }));
		const reveal = useResultReveal(true);
		reveal.start();
		reveal.reveal(image(450));
		expect(window.scrollBy).toHaveBeenCalledExactlyOnceWith({ top: 300, behavior: "instant" });
	});
	it("keeps a click for its connected, sized image and reveals only once as it streams", () => {
		const reveal = useResultReveal(true);
		reveal.start();
		reveal.reveal(Object.assign(image(900), { isConnected: false }));
		reveal.reveal(Object.assign(image(900), { naturalWidth: 0 }));
		const preview = Object.assign(image(1000), { complete: false });
		reveal.reveal(preview);
		reveal.reveal(Object.assign(preview, { complete: true }));
		expect(window.scrollBy).toHaveBeenCalledExactlyOnceWith({ top: 818, behavior: "instant" });
	});
	it.each([
		[195, 560, true, 1],
		[195, 650, true, 0],
		[15, 560, true, 0],
		[195, 560, false, 0],
	] as const)(
		"handles a second click on the row at %i, %i while disabled=%s",
		(clientX, clientY, disabled, scrolls) => {
			const button = {
				disabled: false,
				parentElement: document,
				contains: () => false,
				getBoundingClientRect: () => ({ left: 100, right: 300, top: 540, bottom: 580 }),
			};
			Object.assign(document, { activeElement: { closest: () => button } });
			const reveal = useResultReveal(true);
			reveal.start();
			button.disabled = disabled;
			document.dispatchEvent(Object.assign(new Event("pointerdown"), { clientX, clientY }));
			reveal.reveal(image(1100));
			expect(window.scrollBy).toHaveBeenCalledTimes(scrolls);
		},
	);
	it.each([
		"wheel",
		"touchmove",
		"pointerdown",
		"keydown",
		"input",
		"visibilitychange",
		"blur",
		"pagehide",
	])("respects a subsequent %s", (type) => {
		const reveal = useResultReveal(true);
		reveal.start();
		const target = type === "blur" || type === "pagehide" ? window : document;
		target.dispatchEvent(new Event(type));
		reveal.reveal(image(1100));
		expect(window.scrollBy).not.toHaveBeenCalled();
	});
	it("drops a pending reveal on unmount and when the image editor is inactive", () => {
		for (const active of [true, false]) {
			const reveal = useResultReveal(active);
			reveal.start();
			if (active) unmount();
			reveal.reveal(image(1100));
		}
		expect(window.scrollBy).not.toHaveBeenCalled();
	});
});
