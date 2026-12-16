import { runWithCloudflareFreeEligibility } from "@repo/utils/free-eligibility";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({
	ensureFreeMonthlyCreditGrant: vi.fn(),
	ensureOneTimeLoginCreditGrant: vi.fn(),
	hasMatchingFreeMonthlyCreditGrant: vi.fn(),
}));
const databaseClient = vi.hoisted(() => ({ db: { kind: "database-client" } }));
const logs = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock("@repo/database/media-login-bonus", () => database);
vi.mock("@repo/database/client", () => databaseClient);
vi.mock("@repo/logs", () => ({ logger: logs }));

import { grantMissingLoginBonus } from "./free-plan-credits";

const grant = (ownerId: string) =>
	runWithCloudflareFreeEligibility("US", () => grantMissingLoginBonus(ownerId));

describe("one lifetime Free sign-in allowance", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		database.ensureOneTimeLoginCreditGrant.mockResolvedValue({ status: "GRANTED" });
	});
	afterEach(() => vi.useRealTimers());

	it.each(["IN", undefined])("skips the missing grant for %s", async (country) => {
		await runWithCloudflareFreeEligibility(country, () => grantMissingLoginBonus("owner"));
		expect(database.ensureOneTimeLoginCreditGrant).not.toHaveBeenCalled();
	});

	it("uses only a locked lifetime grant across month boundaries", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-10-24T00:00:00Z"));
		await grant("user-1");
		database.ensureOneTimeLoginCreditGrant.mockResolvedValue({ status: "ALREADY_GRANTED" });
		vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
		await grant("user-1");
		expect(database.ensureOneTimeLoginCreditGrant).toHaveBeenCalledTimes(2);
		expect(database.ensureOneTimeLoginCreditGrant).toHaveBeenCalledWith(
			{ ownerId: "user-1", receiptChecked: true },
			databaseClient.db,
		);
		expect(database.ensureFreeMonthlyCreditGrant).not.toHaveBeenCalled();
		expect(database.hasMatchingFreeMonthlyCreditGrant).not.toHaveBeenCalled();
	});

	it.each(["ANONYMOUS_USER", "USER_NOT_FOUND"])(
		"does not fall back to monthly credits for %s",
		async (status) => {
			database.ensureOneTimeLoginCreditGrant.mockResolvedValue({ status });
			await expect(grant("guest-1")).resolves.toBeUndefined();
			expect(database.ensureFreeMonthlyCreditGrant).not.toHaveBeenCalled();
		},
	);

	it("keeps funded requests available when the lifetime grant must retry", async () => {
		database.ensureOneTimeLoginCreditGrant.mockRejectedValueOnce(
			new Error("private connection failure must not be logged"),
		);
		await grant("user-1");
		expect(database.ensureFreeMonthlyCreditGrant).not.toHaveBeenCalled();
		expect(logs.warn).toHaveBeenCalledWith("Login credit bonus could not be granted", {
			ctx: "loginCreditBonus",
			userId: "user-1",
			errorType: "Error",
		});
		expect(JSON.stringify(logs.warn.mock.calls)).not.toContain("private connection failure");
	});
});
