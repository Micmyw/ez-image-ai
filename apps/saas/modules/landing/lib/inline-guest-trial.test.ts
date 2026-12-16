import { afterEach, describe, expect, it, vi } from "vitest";

import { rememberInlineGuestTrial, shouldRestoreInlineGuestTrial } from "./inline-guest-trial";

describe("inline guest editor", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});
	it("stores only an expiring location hint, never a claim or instruction", () => {
		vi.useFakeTimers();
		let stored = "";
		const location = { pathname: "/create", search: "" };
		vi.stubGlobal("window", {
			location,
			sessionStorage: {
				getItem: () => stored,
				setItem: (_: string, value: string) => {
					stored = value;
				},
			},
		});
		expect(shouldRestoreInlineGuestTrial()).toBe(false);
		rememberInlineGuestTrial();
		expect(Object.keys(JSON.parse(stored))).toEqual(["path", "expiresAt"]);
		expect(shouldRestoreInlineGuestTrial()).toBe(true);
		location.pathname = "/other";
		expect(shouldRestoreInlineGuestTrial()).toBe(false);
		location.pathname = "/create";
		vi.advanceTimersByTime(86400000);
		expect(shouldRestoreInlineGuestTrial()).toBe(false);
	});
});
