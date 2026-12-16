import { describe, expect, it, vi } from "vitest";

import { getAssetPromptRecords, saveReferencePromptRecord } from "./prompt-records";
import type { MediaDatabaseClient } from "./types";

const input = {
	ownerId: "owner-a",
	assetId: "asset-a",
	productKey: "image-nano-banana-2-lite",
	prompt: "把背景换成森林",
	captureId: "capture-a",
};

describe("private reference prompt capture", () => {
	it("records an owned draft with one statement and selects no private prompt", async () => {
		const query = vi.fn().mockResolvedValue([{ allowed: true, owned: true, created: true }]);
		const result = await saveReferencePromptRecord(input, { $queryRaw: query } as never);
		expect(query).toHaveBeenCalledOnce();
		expect(result).toEqual({ id: expect.stringMatching(/^prompt_[a-f0-9]{64}$/) });
		const [strings, ...args] = query.mock.calls[0]!;
		const sql = strings.join("?");
		expect(sql).toContain("ON CONFLICT (id) DO NOTHING");
		expect(sql).not.toContain(input.prompt);
		expect(args).toContainEqual(expect.stringContaining(input.prompt));
	});
	it.each([
		[{ allowed: false }, "RATE_LIMITED"],
		[{ allowed: true, owned: false }, "NOT_FOUND"],
		[{ allowed: true, owned: true, created: false }, "IDEMPOTENCY_CONFLICT"],
	] as const)("does not bypass %s", async (row, error) => {
		const query = vi.fn().mockResolvedValueOnce([row]).mockResolvedValue([]);
		await expect(saveReferencePromptRecord(input, { $queryRaw: query } as never)).rejects.toThrow(
			error,
		);
		expect(query).toHaveBeenCalledTimes(error === "IDEMPOTENCY_CONFLICT" ? 2 : 1);
	});
	it("keeps unsubmitted drafts and real job prompts separate", async () => {
		const client = {
			auditLog: {
				findMany: vi.fn(async () => [
					{
						id: "draft",
						createdAt: new Date("2026-11-13"),
						metadata: { source: "REFERENCE_DRAFT", prompt: "unsent", productKey: "model" },
					},
				]),
			},
			generationJobAsset: {
				findMany: vi.fn(async () => [
					{
						job: {
							id: "job",
							inputSnapshot: {
								prompt: "actually submitted",
								temporaryReference: { token: "private" },
							},
							productKey: "model",
							createdAt: new Date("2026-11-12"),
						},
					},
				]),
			},
		} as unknown as MediaDatabaseClient;
		const records = await getAssetPromptRecords("asset", client);
		expect(records.map(({ prompt, source }) => ({ prompt, source }))).toEqual([
			{ prompt: "unsent", source: "REFERENCE_DRAFT" },
			{ prompt: "actually submitted", source: "GENERATION_JOB" },
		]);
		expect(JSON.stringify(records)).not.toContain("private");
	});
});
