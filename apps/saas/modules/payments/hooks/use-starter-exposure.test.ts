import { afterEach, describe, expect, it, vi } from "vitest";

import { trackPricingSelection, trackStarterClick } from "../lib/conversion";
import { observeOfferExposure, observeStarterOffer } from "./use-starter-exposure";

const sent = vi.hoisted(() => vi.fn(async (_event: { name: string }) => "sent"));
vi.mock("@repo/utils/lib/growth-analytics-browser", () => ({ trackBrowserGrowthEvent: sent }));
vi.mock("@shared/hooks/cookie-consent", () => ({}));

function setup(pricing = false) {
	vi.useFakeTimers();
	let intersect!: (ratio: number) => void;
	let coverChanged!: () => void;
	let covered = false;
	const target = {
		isConnected: true,
		getBoundingClientRect: () => ({ x: 0, y: 0, width: 100, height: 50 }),
		contains: () => !covered,
	} as unknown as HTMLElement;
	const doc = Object.assign(new EventTarget(), {
		cookie: "consent=true; consent_version=2",
		visibilityState: "visible",
		elementFromPoint: () => target,
		body: {},
	});
	vi.stubGlobal("document", doc);
	vi.stubGlobal("window", globalThis);
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			constructor(callback: (rows: object[]) => void) {
				intersect = (ratio) => callback([{ isIntersecting: ratio > 0, intersectionRatio: ratio }]);
			}
			observe() {}
			disconnect() {}
		},
	);
	vi.stubGlobal(
		"MutationObserver",
		class {
			constructor(callback: () => void) {
				coverChanged = callback;
			}
			observe() {}
			disconnect() {}
		},
	);
	const stop = pricing
		? observeOfferExposure(target, () => trackPricingSelection("section"))
		: observeStarterOffer(target, "homepage_popup");
	return {
		doc,
		stop,
		intersect,
		target,
		cover: (value: boolean) => {
			covered = value;
			coverChanged();
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	sent.mockClear();
});

describe("Starter impressions", () => {
	it("counts the pricing tabs separately from Starter when unobstructed for a second", () => {
		const { intersect, cover } = setup(true);
		cover(true);
		intersect(1);
		vi.advanceTimersByTime(1800);
		expect(sent).not.toHaveBeenCalled();
		cover(false);
		vi.advanceTimersByTime(1000);
		expect(sent).toHaveBeenCalledExactlyOnceWith({
			name: "pricing_section_viewed",
			properties: {},
		});
	});
	it("requires an uninterrupted second at half visibility, in the foreground and unobstructed", () => {
		const { doc, intersect, cover } = setup();
		intersect(0.49);
		vi.advanceTimersByTime(1800);
		intersect(0.5);
		vi.advanceTimersByTime(950);
		cover(true);
		vi.advanceTimersByTime(2000);
		cover(false);
		vi.advanceTimersByTime(900);
		doc.visibilityState = "hidden";
		doc.dispatchEvent(new Event("visibilitychange"));
		vi.advanceTimersByTime(1800);
		doc.visibilityState = "visible";
		doc.dispatchEvent(new Event("visibilitychange"));
		vi.advanceTimersByTime(600);
		cover(false);
		vi.advanceTimersByTime(399);
		expect(sent).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(sent).toHaveBeenCalledExactlyOnceWith({
			name: "starter_plan_viewed",
			properties: { starterEntry: "homepage_popup" },
		});
	});
	it("counts fast clicks separately but never doubles their impression", () => {
		const { intersect, target } = setup();
		intersect(1);
		trackStarterClick("homepage_popup", target);
		vi.advanceTimersByTime(1200);
		trackStarterClick("homepage_popup", target);
		expect(sent.mock.calls.map(([event]) => event.name)).toEqual([
			"starter_plan_viewed",
			"starter_plan_clicked",
			"starter_plan_clicked",
		]);
	});
	it("keeps offer activation usable when the browser denies cookie access", () => {
		const { doc, target } = setup();
		Object.defineProperty(doc, "cookie", {
			get() {
				throw new Error("SecurityError");
			},
		});
		expect(() => trackStarterClick("homepage_popup", target)).not.toThrow();
		expect(sent.mock.calls.map(([event]) => event.name)).not.toContain("starter_plan_viewed");
	});
	it.each(["unmount", "withdrawal"])("drops a timer after %s", (cause) => {
		const { stop, intersect, doc } = setup();
		intersect(1);
		if (cause === "unmount") stop?.();
		else doc.cookie = "consent=false";
		vi.advanceTimersByTime(2000);
		expect(sent).not.toHaveBeenCalled();
	});
});
