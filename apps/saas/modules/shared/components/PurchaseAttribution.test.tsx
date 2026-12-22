import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PurchaseAttribution } from "./PurchaseAttribution";

const state = vi.hoisted(() => ({
	analyticsAllowed: true,
	capture: vi.fn(),
	track: vi.fn(),
}));
vi.mock("@payments/lib/conversion", () => ({ trackPricingSelection: state.track }));
vi.mock("@shared/hooks/cookie-consent", () => ({ useCookieConsent: () => state }));
vi.mock("@shared/lib/purchase-attribution", () => ({
	captureCheckoutTrigger: state.capture,
	captureRegistrationFirstTouch: vi.fn(),
	clearPurchaseAttribution: vi.fn(),
	preparePurchaseAttribution: vi.fn(),
}));
vi.mock("react", () => ({ useEffect: (effect: () => void) => effect() }));

class Anchor {
	constructor(
		readonly href: string,
		readonly disabled = false,
	) {}
	closest() {
		return this;
	}
	hasAttribute() {
		return false;
	}
	getAttribute(key: string) {
		if (key === "href") return this.href;
		if (key === "aria-disabled" && this.disabled) return "true";
		return null;
	}
}

let click: (event: { target: Anchor; button: number }) => void;
beforeEach(() => {
	state.analyticsAllowed = true;
	vi.clearAllMocks();
	vi.stubGlobal("Element", Anchor);
	vi.stubGlobal("document", {
		addEventListener: (_name: string, callback: typeof click) => {
			click = callback;
		},
	});
	vi.stubGlobal("window", { location: new URL("https://example.test/") });
});
afterEach(() => {
	vi.unstubAllGlobals();
});

describe("navigation to pricing", () => {
	it("counts same-page pricing and direct pass links, excluding plans with their own handlers", () => {
		PurchaseAttribution();
		for (const href of ["#pricing", "/pricing?lang=fr", "/image-pass", "/pricing?plan=starter"])
			click({ button: 0, target: new Anchor(href) });
		click({ button: 0, target: new Anchor("/pricing", true) });
		click({ button: 0, target: new Anchor("https://other.test/pricing") });
		click({ button: 2, target: new Anchor("/pricing") });
		expect(state.capture).toHaveBeenCalledTimes(3);
		expect(state.track.mock.calls).toEqual([["navigation"], ["navigation"], ["image-pass"]]);
	});
	it("keeps checkout attribution independent of optional navigation tracking", () => {
		state.analyticsAllowed = false;
		PurchaseAttribution();
		click({ button: 0, target: new Anchor("/pricing") });
		expect(state.capture).toHaveBeenCalledOnce();
		expect(state.track).not.toHaveBeenCalled();
	});
});
