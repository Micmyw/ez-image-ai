import { SEEAPI_INPUT_DELEGATION_REASON } from "@repo/config";
import { describe, expect, it, vi } from "vitest";

import {
	hasCurrentApprovedMediaAssetEvidence,
	hasCurrentImageInputEvidence,
	listReadableMediaAssets,
} from "./assets";

type MediaAssetReadRecord = Parameters<typeof hasCurrentApprovedMediaAssetEvidence>[0];
const now = new Date("2026-08-24T00:00:00.000Z");
const validUntil = new Date("2026-08-24T01:00:00.000Z");
const verification = {
	provider: "sightengine",
	ruleVersion: "media-safety-2026-08-23.1",
	policyVersion: "media-policy-2026-08-23.1",
	now,
};

function readableAsset(): MediaAssetReadRecord {
	return {
		ownerType: "USER",
		kind: "INPUT",
		status: "READY",
		retentionClass: "ACCOUNT",
		mimeType: "image/png",
		checksum: "a".repeat(64),
		verificationEngine: "legacy",
		verificationGeneration: 2,
		verificationAttemptCount: 3,
		verificationProvider: verification.provider,
		verificationRuleVersion: verification.ruleVersion,
		verificationPolicyVersion: verification.policyVersion,
		verificationProviderTaskId: "provider-task-3",
		verificationValidUntil: validUntil,
		deletedAt: null,
		moderationResults: [
			{
				assetChecksum: "a".repeat(64),
				verificationGeneration: 2,
				attemptNumber: 3,
				evidenceKind: "INPUT",
				provider: verification.provider,
				providerTaskId: "provider-task-3",
				ruleVersion: verification.ruleVersion,
				policyVersion: verification.policyVersion,
				status: "APPROVED",
				reasonCode: "ALLOW",
				validUntil,
			},
		],
	};
}

describe("media asset read authorization", () => {
	it("rejects historical SeeAPI failure evidence for input reuse and output access", () => {
		const asset = readableAsset();
		asset.verificationProvider = "seeapi";
		Object.assign(asset.moderationResults[0]!, {
			provider: "seeapi",
			status: "BYPASSED",
			reasonCode: SEEAPI_INPUT_DELEGATION_REASON,
		});
		const boundary = { ...verification, provider: "seeapi" };
		expect(hasCurrentImageInputEvidence(asset, boundary)).toBe(false);
		expect(hasCurrentApprovedMediaAssetEvidence(asset, boundary)).toBe(false);
		for (const change of [
			{ kind: "OUTPUT" },
			{ retentionClass: "GUEST" },
			{ verificationEngine: "video-workflow-v1" },
			{ checksum: "b".repeat(64) },
			{ verificationProviderTaskId: "different-task" },
			{ verificationAttemptCount: 4 },
			{ verificationGeneration: 3 },
			{ verificationValidUntil: now },
		]) {
			expect(
				hasCurrentImageInputEvidence({ ...asset, ...change } as MediaAssetReadRecord, boundary),
			).toBe(false);
		}
	});
	it.each(["sightengine", "seeapi+sightengine", "sightengine+seeapi"])(
		"preserves complete historical %s approval after retirement without rewriting it",
		(provider) => {
			const asset = readableAsset();
			asset.verificationProvider = provider;
			asset.moderationResults[0]!.provider = provider;
			const before = structuredClone(asset);
			expect(
				hasCurrentApprovedMediaAssetEvidence(asset, { ...verification, provider: "seeapi" }),
			).toBe(true);
			expect(hasCurrentImageInputEvidence(asset, { ...verification, provider: "seeapi" })).toBe(
				false,
			);
			expect(asset).toEqual(before);
		},
	);
	it("does not turn incomplete, stale, mismatched, bypassed or video history into image approval", () => {
		const asset = readableAsset();
		const evidence = asset.moderationResults[0]!;
		const invalid = [
			{ ...asset, status: "VERIFYING" as const },
			{ ...asset, status: "QUARANTINED" as const },
			{ ...asset, verificationEngine: "video-workflow-v1" },
			{ ...asset, mimeType: "video/mp4" },
			{ ...asset, verificationValidUntil: now },
			{ ...asset, verificationRuleVersion: "different" },
			{ ...asset, verificationPolicyVersion: "different" },
			{ ...asset, moderationResults: [] },
			{
				...asset,
				moderationResults: [
					{
						...evidence,
						status: "BYPASSED" as const,
						reasonCode: "MODERATION_TECHNICAL_FAILURE_BYPASS",
					},
				],
			},
			{ ...asset, moderationResults: [{ ...evidence, verificationGeneration: 1 }] },
			{ ...asset, moderationResults: [{ ...evidence, provider: "seeapi" }] },
			{ ...asset, moderationResults: [{ ...evidence, assetChecksum: "b".repeat(64) }] },
		];
		for (const value of invalid)
			expect(
				hasCurrentApprovedMediaAssetEvidence(value, { ...verification, provider: "seeapi" }),
			).toBe(false);
	});
	it("applies approval, owner, visibility and history before the page limit", async () => {
		const query = vi.fn().mockResolvedValue([{ id: "visible" }, { id: "lookahead" }]);
		const page = await listReadableMediaAssets(
			{
				ownerType: "USER",
				ownerId: "owner",
				take: 1,
				mimeTypePrefix: "image/",
				verification: { ...verification, provider: "seeapi" },
			},
			{ $queryRaw: query },
		);
		expect(page).toEqual({ items: [{ id: "visible" }], hasMore: true });
		expect(query).toHaveBeenCalledOnce();
		const [parts, ...args] = query.mock.calls[0]!;
		const { Prisma } = await import("../../generated/client");
		const sql = Prisma.sql(parts, ...args);
		expect(sql.values).toEqual(
			expect.arrayContaining([
				"owner",
				"image/%",
				"seeapi",
				["sightengine", "seeapi+sightengine", "sightengine+seeapi"],
				2,
			]),
		);
		expect(sql.text).toContain("evidence.status='APPROVED'");
		expect(sql.text).not.toMatch(/rawEnvelope|categories|sourceUrl|objectKey/);
	});
	it("requires an unexpired READY claim and the latest exact APPROVED evidence", () => {
		const valid = readableAsset();
		expect(hasCurrentApprovedMediaAssetEvidence(valid, verification)).toBe(true);

		const evidence = valid.moderationResults[0]!;
		const invalid: Parameters<typeof hasCurrentApprovedMediaAssetEvidence>[0][] = [
			{ ...valid, verificationValidUntil: null },
			{ ...valid, verificationValidUntil: now },
			{ ...valid, verificationProvider: "legacy-provider" },
			{ ...valid, verificationRuleVersion: "legacy-rule" },
			{ ...valid, verificationPolicyVersion: "legacy-policy" },
			{ ...valid, checksum: null },
			{ ...valid, moderationResults: [] },
			{
				...valid,
				moderationResults: [{ ...evidence, status: "REJECTED" }],
			},
			{
				...valid,
				moderationResults: [{ ...evidence, assetChecksum: "b".repeat(64) }],
			},
			{
				...valid,
				moderationResults: [{ ...evidence, verificationGeneration: 1 }],
			},
			{
				...valid,
				moderationResults: [{ ...evidence, attemptNumber: 2 }],
			},
			{
				...valid,
				moderationResults: [{ ...evidence, evidenceKind: "OUTPUT" }],
			},
			{
				...valid,
				moderationResults: [{ ...evidence, providerTaskId: "provider-task-old" }],
			},
			{
				...valid,
				moderationResults: [{ ...evidence, provider: "legacy-provider" }],
			},
			{
				...valid,
				moderationResults: [{ ...evidence, ruleVersion: "legacy-rule" }],
			},
			{
				...valid,
				moderationResults: [{ ...evidence, policyVersion: "legacy-policy" }],
			},
			{
				...valid,
				moderationResults: [{ ...evidence, validUntil: new Date(validUntil.getTime() + 1) }],
			},
		];

		for (const asset of invalid) {
			expect(hasCurrentApprovedMediaAssetEvidence(asset, verification)).toBe(false);
		}
	});
});
