import { beforeEach, describe, expect, it, vi } from "vitest";

import { withGuestDraftClaimTiming } from "./guest-draft-claim-timing";

const warn = vi.hoisted(() => vi.fn());
vi.mock("@repo/logs", () => ({ logger: { warn } }));

describe("guest draft claim timing", () => {
	beforeEach(() => warn.mockClear());
	it("keeps fast claims quiet and passes the original result through", async () => {
		await expect(
			withGuestDraftClaimTiming(
				async (mark) => {
					mark("bootstrap_lock");
					mark("commit");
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
			async (mark, record) => {
				mark("database_claim");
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
			phaseMs: { acquire: 0, database_claim: 6100 },
			databaseMs: { claimLockMs: 6001, assetLocksMs: 3, assetTransferMs: 7 },
		});
	});
	it("reports a slow lock phase without forwarding inputs or error details", async () => {
		let t = 0;
		const error = Object.assign(new Error("private raw details"), { code: "P2028" });
		await expect(
			withGuestDraftClaimTiming(
				async (mark) => {
					t = 34;
					mark("bootstrap_lock");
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
			phase: "bootstrap_lock",
			phaseMs: { acquire: 34, bootstrap_lock: 6096 },
		});
	});
	it("separates transaction entry, lock calls, transfer, commit and post-commit display", async () => {
		let t = 0;
		await withGuestDraftClaimTiming(
			async (mark) => {
				t = 27;
				mark("bootstrap_lock");
				t = 65;
				mark("bootstrap_owner");
				t = 102;
				mark("draft_read");
				t = 134;
				mark("asset_locks");
				t = 150;
				mark("asset_transfer");
				t = 180;
				mark("commit");
				t = 3100;
				mark("preparation");
				t = 3180;
			},
			() => t,
		);
		expect(warn).toHaveBeenCalledExactlyOnceWith("media.guest_draft.claim.timing", {
			outcome: "success",
			code: undefined,
			elapsedMs: 3180,
			phase: "preparation",
			phaseMs: {
				acquire: 27,
				bootstrap_lock: 38,
				bootstrap_owner: 37,
				draft_read: 32,
				asset_locks: 16,
				asset_transfer: 30,
				commit: 2920,
				preparation: 80,
			},
		});
	});
});
