import { describe, expect, it } from "vitest";

import { isCredentialFreePublicDocument } from "./auth-cookie";

describe("public document credential hints", () => {
	it("keeps the anonymous document independent of the trial browser ID", () => {
		expect(
			isCredentialFreePublicDocument(
				new Headers({
					"x-next-intl-locale": "en",
					cookie: "consent=true; NEXT_LOCALE=de; __Host-ezpic_guest=browser",
				}),
			),
		).toBe(true);
		expect(isCredentialFreePublicDocument(new Headers())).toBe(false);
	});
	it.each([
		["authorization", "Bearer credential"],
		["rsc", "1"],
		["cookie", "__Secure-better-auth.session_token=expired"],
		["cookie", "__Host-ezpic_guest=browser; __Secure-better-auth.session_token=guest"],
		["cookie", "consent=true; better-auth-session_token=legacy"],
		["cookie", "a=1, __Host-better-auth.session_data=encrypted"],
	])("preserves the live read for %s %s", (key, value) => {
		expect(
			isCredentialFreePublicDocument(new Headers({ "x-next-intl-locale": "en", [key]: value })),
		).toBe(false);
	});
});
