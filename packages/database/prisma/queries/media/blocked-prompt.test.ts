import { describe, expect, it, vi } from "vitest";

const observation = vi.hoisted(() => vi.fn());
vi.mock("./moderation-operations", () => ({ recordTextModerationOutcome: observation }));

import { recordBlockedPromptAttempt } from "./blocked-prompt";
import type { MediaTransactionClient } from "./types";

describe("blocked text prompt persistence", () => {
	it("stores only validated server-observed guest browser identity", async () => {
		const write = vi.fn().mockResolvedValue(1);
		const client = {
			$transaction: async (work: (tx: unknown) => Promise<unknown>) => work({ $executeRaw: write }),
		} as unknown as MediaTransactionClient;
		for (const audience of ["GUEST", "ACCOUNT"] as const) {
			await recordBlockedPromptAttempt(
				{
					decision: "REJECT",
					provider: "seeapi",
					ruleVersion: "v1",
					reasonCode: "BLOCKED",
					inputFingerprint: "fingerprint",
				},
				{
					userId: "owner",
					audience,
					browserSubjectHash: "a".repeat(64),
					prompt: "prompt",
					productKey: "model",
					sourceAssetId: "asset",
				},
				client,
			);
			const metadata = JSON.parse(write.mock.calls.at(-1)?.[4]);
			if (audience === "GUEST")
				expect(metadata).toMatchObject({
					guestBrowserIdentityVersion: 1,
					browserSubjectHash: "a".repeat(64),
				});
			else expect(metadata).not.toHaveProperty("browserSubjectHash");
		}
	});
	it.each([undefined, "GUEST", "ACCOUNT"] as const)(
		"records original text and actor with audience %s in the same transaction as the moderation outcome",
		async (audience) => {
			const write = vi.fn().mockResolvedValue(1);
			const tx = { $executeRaw: write };
			const transaction = vi.fn(async (work) => work(tx));
			const client = { $transaction: transaction } as unknown as MediaTransactionClient;
			const moderation = {
				decision: "REJECT" as const,
				provider: "waffo",
				ruleVersion: "v1",
				reasonCode: "TEST_BLOCKED",
				inputFingerprint: "fingerprint",
			};
			const context = {
				userId: "owner",
				audience,
				prompt: "original private text",
				productKey: "model",
				sourceAssetId: "asset",
			};
			await recordBlockedPromptAttempt(moderation, context, client);
			expect(observation).toHaveBeenCalledWith(
				{ targetType: "TEXT_ATTEMPT", targetId: "fingerprint", moderation },
				tx,
			);
			expect(write).toHaveBeenCalledOnce();
			const [sql, ownerId, targetId, after, metadata] = write.mock.calls[0]!;
			expect(sql.join("?")).toContain("MEDIA_TEXT_MODERATION_BLOCKED");
			expect(ownerId).toBe(context.userId);
			expect(targetId).toBe(moderation.inputFingerprint);
			expect(JSON.parse(after)).toEqual(moderation);
			expect(JSON.parse(metadata)).toEqual({
				schemaVersion: 1,
				...(audience ? { audience } : {}),
				prompt: context.prompt,
				productKey: "model",
				sourceAssetId: "asset",
			});
			expect(transaction).toHaveBeenCalledOnce();
		},
	);
});
