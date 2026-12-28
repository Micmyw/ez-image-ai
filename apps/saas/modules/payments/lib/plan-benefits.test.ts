import { EZPIC_PRODUCT_KEYS, getPlanEntitlement, PAID_PLAN_IDS } from "@repo/config/client";
import { ACTIVE_VIDEO_MODELS } from "@repo/config/video-models";
import { describe, expect, it } from "vitest";

import { planImageAccess, sharedPackBonus } from "./plan-benefits";
import { planVideoCatalog } from "./plan-model-catalog.server";

describe("public model access", () => {
	it.each(PAID_PLAN_IDS)("lists each available %s image model once", (planId) => {
		const access = planImageAccess(planId);
		const keys = access.groups.flatMap((group) => group.keys);
		const plan = getPlanEntitlement(planId);
		expect(keys.toSorted()).toEqual(plan.allowedProducts.toSorted());
		expect(access.includesAll).toBe(keys.length === EZPIC_PRODUCT_KEYS.length);
		expect(access.groups.map(({ family }) => family)).toEqual([
			"GPT Image",
			"Nano Banana",
			"MiniMax",
			"Seedream",
		]);
		expect(sharedPackBonus).toBe(20);
	});

	it("projects only active video display names, without prices or output estimates", () => {
		const groups = planVideoCatalog();
		expect(groups.slice(0, 4).map(({ family }) => family)).toEqual([
			"Seedance",
			"HappyWan",
			"Kling",
			"Veo",
		]);
		for (const group of groups) {
			expect(Object.keys(group).sort()).toEqual(["family", "models"]);
			expect(group.models).toEqual(
				ACTIVE_VIDEO_MODELS.filter((model) => model.family === group.family).map(
					(model) => model.label,
				),
			);
		}
		expect(groups.flatMap(({ models }) => models).sort()).toEqual(
			ACTIVE_VIDEO_MODELS.map(({ label }) => label).sort(),
		);
		expect(JSON.stringify(groups)).not.toMatch(/video-|credits|price|provider|count/i);
	});
});
