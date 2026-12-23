import { expect, it, vi } from "vitest";

const read = vi.hoisted(() => vi.fn());
vi.mock("@repo/database/client", () => ({ getSnapshotReader: () => "reader" }));
vi.mock("@repo/database/video-retail-eligibility", () => ({ readDisabledVideoKeys: read }));

import { applyPublicVideoSwitches } from "./public-availability.server";

const plans = {
	"video-seedance-2-6": { ready: true, rates: { standard: "221" } },
	"video-seedance-2-5": { ready: true },
	"video-happywan": { ready: false },
};

it("preserves estimates and other model settings while a single product is paused", async () => {
	read.mockResolvedValueOnce(new Set(["media.model.video-seedance-2-6.enabled"]));
	const result = await applyPublicVideoSwitches(plans);
	expect(result["video-seedance-2-6"]).toEqual({ ready: false, rates: { standard: "221" } });
	expect(result["video-seedance-2-5"].ready).toBe(true);
	expect(result["video-happywan"].ready).toBe(false);
	expect(plans["video-seedance-2-6"].ready).toBe(true);
});

it.each([
	"media.generation.enabled",
	"media.video.enabled",
	"media.video.authenticated.enabled",
	"unavailable",
])("keeps the public studio in preview mode for %s", async (key) => {
	if (key === "unavailable") read.mockRejectedValueOnce(new Error("unavailable"));
	else read.mockResolvedValueOnce(new Set([key]));
	const result = await applyPublicVideoSwitches(plans);
	expect(Object.values(result).every((plan) => !plan.ready)).toBe(true);
});
