import { describe, expect, it } from "vitest";

import { rewardDays, safeInviteUrl } from "./rewards";

describe("credit rewards", () => {
	it.each([0, 1, 2, 3, 4, 5, 6, 27])(
		"keeps the same three days visible after claim for streak %i",
		(previous) => {
			const before = rewardDays(previous, false);
			const after = rewardDays(previous + 1, true);
			expect(before.map(({ day }) => day)).toEqual(after.map(({ day }) => day));
			expect(before.filter((d) => d.today)).toEqual([
				{ day: previous + 1, credits: previous % 3 === 2 ? 4 : 2, today: true, claimed: false },
			]);
			expect(after.filter((d) => d.claimed)).toHaveLength((previous % 3) + 1);
			expect(after.find((d) => d.today)?.claimed).toBe(true);
		},
	);
	it("only shares an opaque invite code at the current site", () => {
		const origin = "https://studio.test";
		const invite = origin + "/api/rewards/invite?code=" + "f".repeat(32);
		expect(safeInviteUrl(invite, origin)).toBe(invite);
		for (const url of [
			null,
			"invalid",
			invite + "#private",
			invite + "&prompt=private",
			invite.replace("studio", "other"),
			invite.replace("invite", "account"),
			invite.slice(0, -1),
			invite.replace("studio", "user@studio"),
		]) {
			expect(safeInviteUrl(url, origin)).toBeNull();
		}
	});
});
