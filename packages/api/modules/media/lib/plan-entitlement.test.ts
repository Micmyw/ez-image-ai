import { beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({ findEffectiveSubscription: vi.fn() }));

vi.mock("@repo/database/media-effective-subscription", () => ({
	findEffectivePaidSubscription: database.findEffectiveSubscription,
}));
vi.mock("@repo/database/client", () => ({ db: {} }));

import { loadUserPlanEntitlement } from "./plan-entitlement";

describe("loadUserPlanEntitlement", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("keeps the paid plan selected by the server-side grace query", async () => {
		const now = new Date("2026-08-25T06:00:00.000Z");
		database.findEffectiveSubscription.mockResolvedValue({
			status: "PAST_DUE",
			graceEndsAt: new Date("2026-08-26T06:00:00.000Z"),
			plan: { metadata: { planId: "creator" }, name: "creator" },
		});

		await expect(loadUserPlanEntitlement("user-1", { now })).resolves.toMatchObject({
			id: "creator",
			maximumInputBytes: 20 * 1024 * 1024,
			allowedProducts: [
				"image-minimax-h3",
				"image-nano-banana-3",
				"image-nano-banana-2-lite",
				"image-nano-banana",
				"image-nano-banana-2",
				"image-nano-banana-pro",
				"image-gpt-image-1-5",
				"image-gpt-image-2",
				"image-gpt-image-2-5-flare",
				"image-gpt-image-2-5-sunburst",
				"image-gpt-image-2-6-flare",
				"image-gpt-image-2-6-sunburst",
				"image-seedream-4",
				"image-seedream-4-5",
				"image-seedream-5-lite",
				"image-seedream-5-pro",
				"image-seedream-5-5",
			],
		});
		expect(database.findEffectiveSubscription).toHaveBeenCalledWith(
			{ ownerType: "USER", ownerId: "user-1", now },
			expect.anything(),
		);
	});

	it("restores Free model and input limits when no paid subscription remains effective", async () => {
		database.findEffectiveSubscription.mockResolvedValue(null);

		await expect(loadUserPlanEntitlement("user-2")).resolves.toMatchObject({
			id: "free",
			maximumInputBytes: 10 * 1024 * 1024,
			allowedProducts: ["image-minimax-h3", "image-nano-banana-2-lite", "image-gpt-image-2"],
		});
	});
});
