import { afterEach, describe, expect, it, vi } from "vitest";

import { publicPageIndexing } from "../../public-content/lib/indexing";
import {
	creditPackSignupHref,
	parseCreditPackSelection,
	rememberCreditPackSelection,
	takeCreditPackSelection,
} from "./credit-pack-selection";

const selection = { packKey: "credits-3000", provider: "waffo" } as const;
const params = { resume: "credit-packs", pack: selection.packKey, provider: selection.provider };
afterEach(() => vi.unstubAllGlobals());

describe("public credit pack review", () => {
	it("round-trips a localized display choice without a price, checkout, or arbitrary destination", () => {
		const path = creditPackSignupHref(selection, "fr");
		expect(path.split("?")[0]).toBe("/signup");
		const next = new URLSearchParams(path.split("?")[1]).get("redirectTo")!;
		expect(next).toBe("/pricing?resume=credit-packs&pack=credits-3000&provider=waffo&lang=fr");
		const query = Object.fromEntries(new URLSearchParams(next.split("?")[1]));
		expect(parseCreditPackSelection(query)).toEqual(selection);
		expect(publicPageIndexing("/pricing", query).index).toBe(false);
		expect(publicPageIndexing("/pricing").index).toBe(true);
		expect(creditPackSignupHref(selection, "bad-value")).toBe(
			creditPackSignupHref(selection, "en"),
		);
	});
	it.each([
		{ resume: "other" },
		{ resume: ["credit-packs"] },
		{ pack: ["credits-3000"] },
		{ provider: "stripe" },
		{ provider: ["paypal", "waffo"] },
		{ pack: "invalid" },
		{ plan: "creator" },
	])("rejects invalid, duplicate or mixed choices %o", (changes) => {
		expect(parseCreditPackSelection({ ...params, ...changes })).toBeUndefined();
	});
	it("restores display information on Back once and preserves router state", () => {
		const history = {
			state: { __NA: true },
			replaceState(value: { __NA: boolean }) {
				this.state = value;
			},
		};
		vi.stubGlobal("window", { history });
		rememberCreditPackSelection(selection);
		expect(history.state).toEqual({ __NA: true, ezpicCreditPack: selection });
		expect(takeCreditPackSelection()).toEqual(selection);
		expect(history.state).toEqual({ __NA: true });
		expect(takeCreditPackSelection()).toBeUndefined();
	});
	it("allows signup when browser history access is blocked", () => {
		vi.stubGlobal("window", {
			get history() {
				throw new Error("blocked");
			},
		});
		expect(() => rememberCreditPackSelection(selection)).not.toThrow();
		expect(takeCreditPackSelection()).toBeUndefined();
	});
});
