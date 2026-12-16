import { beforeEach, describe, expect, it, vi } from "vitest";

import { withGuestDraftClaimTiming } from "./guest-draft-claim-timing";

const warn = vi.hoisted(() => vi.fn());
vi.mock("@repo/logs", () => ({ logger: { warn } }));

describe("guest draft claim timing", () => {
	beforeEach(() => warn.mockClear());
	it("keeps fast claims quiet and passes the original result through", async () => {
		await expect(
			withGuestDraftClaimTiming(
				async () => {
					return "claimed";
				},
				() => 0,
			),
		).resolves.toBe("claimed");
		expect(warn).not.toHaveBeenCalled();
	});
	it("reports database-side timings independently of the complete statement", async () => {
		let t = 0;
		await withGuestDraftClaimTiming(
			async (record) => {
				t = 6100;
				const diagnostic = {
					claimLockMs: 6001.3,
					assetLocksMs: 2.8,
					assetTransferMs: 7.1,
					draft: "private",
				};
				record(diagnostic);
			},
			() => t,
		);
		expect(warn).toHaveBeenCalledExactlyOnceWith("media.guest_draft.claim.timing", {
			outcome: "success",
			code: undefined,
			elapsedMs: 6100,
			phase: "database_claim",
			databaseMs: { claimLockMs: 6001, assetLocksMs: 3, assetTransferMs: 7 },
		});
	});
	it("reports a slow database call without forwarding inputs or error details", async () => {
		let t = 0;
		const error = Object.assign(new Error("private raw details"), { code: "P2028" });
		await expect(
			withGuestDraftClaimTiming(
				async () => {
					t = 6_130;
					throw error;
				},
				() => t,
			),
		).rejects.toBe(error);
		expect(warn).toHaveBeenCalledExactlyOnceWith("media.guest_draft.claim.timing", {
			outcome: "error",
			code: "P2028",
			elapsedMs: 6130,
			phase: "database_claim",
		});
	});
});
