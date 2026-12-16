import { describe, expect, it, vi } from "vitest";

import {
	acquireImagePhaseOwnership,
	imagePhaseIdentity,
	imagePhaseOwner,
	sameImagePhaseOwner,
	type ImagePhaseLease,
	type ImagePhaseOwner,
	type ImageWorkflowPhase,
} from "./image-phase-ownership";

const databaseNow = new Date("2026-10-22T10:00:00.000Z");
const phase = { kind: "verification", assetId: "asset-1", generation: 2 } as const;
const owner: ImagePhaseOwner = {
	workflowId: "workflow-1",
	phaseKey: "10000000-0000-4000-8000-000000000001",
	epoch: 3,
};
const liveLease: ImagePhaseLease = {
	...owner,
	leasedUntil: new Date(databaseNow.getTime() + 30_000),
};
const uuid1 = "20000000-0000-4000-8000-000000000001";
describe("image phase immutable subject identity", () => {
	it("binds visual ownership to the exact asset generation", () => {
		expect(imagePhaseIdentity(phase)).toEqual({
			phaseKind: "verification",
			subjectId: "asset-1",
			generation: 2,
		});
		expect(imagePhaseIdentity({ ...phase, generation: 3 })).not.toEqual(imagePhaseIdentity(phase));
		expect(imagePhaseIdentity({ ...phase, assetId: "asset-2" })).not.toEqual(
			imagePhaseIdentity(phase),
		);
	});

	it("binds provider ownership to one attempt in its own namespace", () => {
		expect(imagePhaseIdentity({ kind: "generation", attemptId: "asset-1" })).toEqual({
			phaseKind: "generation",
			subjectId: "asset-1",
			generation: 0,
		});
		expect(imagePhaseIdentity({ kind: "generation", attemptId: "attempt-2" })).not.toEqual(
			imagePhaseIdentity({ kind: "generation", attemptId: "attempt-1" }),
		);
	});

	it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
		"rejects invalid verification generation %s before persistence",
		async (generation) => {
			const read = vi.fn();
			await expect(
				acquireImagePhaseOwnership(
					{ phase: { ...phase, generation }, workflowId: owner.workflowId },
					read,
				),
			).rejects.toThrow("INVALID_IMAGE_WORKFLOW_PHASE");
			expect(read).not.toHaveBeenCalled();
		},
	);

	it.each(["", "asset/1", "asset 1", "asset\n1", "资产", "a".repeat(129)])(
		"rejects malformed subject %j",
		(subjectId) => {
			expect(() => imagePhaseIdentity({ ...phase, assetId: subjectId })).toThrow(
				"INVALID_IMAGE_WORKFLOW_PHASE",
			);
			expect(() => imagePhaseIdentity({ kind: "generation", attemptId: subjectId })).toThrow(
				"INVALID_IMAGE_WORKFLOW_PHASE",
			);
		},
	);

	it("accepts the bounded identifier alphabet and rejects unknown kinds", () => {
		expect(imagePhaseIdentity({ ...phase, assetId: "a_1-".repeat(32) }).subjectId).toHaveLength(
			128,
		);
		expect(() =>
			imagePhaseIdentity({
				kind: "unknown",
				attemptId: "attempt-1",
			} as unknown as ImageWorkflowPhase),
		).toThrow("INVALID_IMAGE_WORKFLOW_PHASE");
	});

	it.each(["", "workflow/1", "workflow 1", "w".repeat(129)])(
		"rejects malformed workflow %j",
		async (workflowId) => {
			const read = vi.fn();
			await expect(acquireImagePhaseOwnership({ phase, workflowId }, read)).rejects.toThrow(
				"INVALID_IMAGE_WORKFLOW_ID",
			);
			expect(read).not.toHaveBeenCalled();
		},
	);
});

describe("image phase receipt", () => {
	it("exports only the three receipt fields and compares every one", () => {
		expect(imagePhaseOwner(liveLease)).toEqual(owner);
		expect(imagePhaseOwner(liveLease)).not.toHaveProperty("leasedUntil");
		expect(sameImagePhaseOwner(owner, { ...owner })).toBe(true);
		for (const changed of [
			{ ...owner, workflowId: "other" },
			{ ...owner, phaseKey: uuid1 },
			{ ...owner, epoch: owner.epoch + 1 },
		])
			expect(sameImagePhaseOwner(owner, changed)).toBe(false);
	});
});
