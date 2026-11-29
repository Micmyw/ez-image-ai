import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isExplicitVideoVerificationTarget } from "../../../../../tests/load/video-verification-target";
import { PrismaClient } from "../../generated/client";
import { findRecentImagePromptRejection, recordBlockedPromptAttempt } from "./blocked-prompt";
import {
	createModeratedGenerationQuoteTransaction,
	fingerprintGenerationQuoteSecurityPayload,
} from "./quotes";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

describe("generation quote moderation migration", () => {
	let client: PrismaClient;

	beforeAll(() => {
		client = new PrismaClient({
			adapter: new PrismaPg({ connectionString: safeTestDatabaseUrl(TEST_DATABASE_URL) }),
		});
	});

	afterAll(async () => client?.$disconnect());

	it("matches a recent text refusal by exact prompt, owner, provider and rule", async () => {
		const input = {
			userId: crypto.randomUUID(),
			prompt: "Edit  the café",
			provider: "seeapi",
			ruleVersion: "rule-v1",
		};
		const verdict = {
			decision: "REJECT" as const,
			reasonCode: "SEEAPI_TEXT_CONTENT_NOT_ALLOWED",
			provider: input.provider,
			ruleVersion: input.ruleVersion,
			inputFingerprint: crypto.randomUUID(),
		};
		await recordBlockedPromptAttempt(
			verdict,
			{ ...input, productKey: "image-minimax-h3", sourceAssetId: "first-image" },
			client,
		);
		expect(await findRecentImagePromptRejection(input, client)).toEqual(verdict);
		for (const change of [
			{ userId: crypto.randomUUID() },
			{ provider: "test" },
			{ ruleVersion: "rule-v2" },
			{ prompt: "Edit the café" },
			{ prompt: "edit  the café" },
			{ prompt: input.prompt.normalize("NFD") },
		]) {
			expect(await findRecentImagePromptRejection({ ...input, ...change }, client)).toBeNull();
		}
	});

	it("ignores expired, future, guest and non-rejection observations", async () => {
		const input = {
			userId: crypto.randomUUID(),
			prompt: "Unchanged text",
			provider: "seeapi",
			ruleVersion: "v1",
		};
		const verdict = {
			decision: "REJECT",
			provider: input.provider,
			ruleVersion: input.ruleVersion,
			reasonCode: "BLOCKED",
		};
		const base = {
			actorUserId: input.userId,
			action: "MEDIA_TEXT_MODERATION_BLOCKED",
			targetType: "GENERATION_QUOTE_REQUEST",
			targetId: crypto.randomUUID(),
			after: verdict,
			metadata: { prompt: input.prompt },
		};
		await client.auditLog.createMany({
			data: [
				{ ...base, createdAt: new Date(Date.now() - 11 * 60_000) },
				{ ...base, createdAt: new Date(Date.now() + 60_000) },
				{ ...base, metadata: { ...base.metadata, audience: "GUEST" } },
				{ ...base, targetType: "GENERATION_RETRY_REQUEST" },
				{ ...base, action: "MEDIA_REFERENCE_PROMPT_SAVED" },
				...["ERROR", "REVIEW", "ALLOW"].map((decision) => ({
					...base,
					after: { ...verdict, decision },
				})),
			],
		});
		expect(await findRecentImagePromptRejection(input, client)).toBeNull();
	});

	it("prevents approved quote security fields from being updated", async () => {
		const suffix = crypto.randomUUID();
		const quoteInput = {
			ownerType: "USER" as const,
			ownerId: `moderation-owner-${suffix}`,
			submittedByUserId: `moderation-owner-${suffix}`,
			productKey: "image-fast",
			catalogVersion: "catalog-v1",
			pricingVersion: "pricing-v1",
			credits: 4n,
			costMicros: 100n,
			inputSnapshot: { kind: "text-to-image", prompt: "approved prompt" },
			pricingSnapshot: {},
			expiresAt: new Date(Date.now() + 60_000),
		};
		const quote = await createModeratedGenerationQuoteTransaction(
			{
				...quoteInput,
				moderation: {
					decision: "ALLOW",
					provider: "test",
					ruleVersion: "TEST_ALLOW_IMMUTABILITY_V1",
					reasonCode: "TEST_ALLOW_IMMUTABILITY",
					inputFingerprint: fingerprintGenerationQuoteSecurityPayload(quoteInput),
				},
			},
			client,
		);

		await expect(
			client.generationQuote.update({
				where: { id: quote.id },
				data: { inputSnapshot: { kind: "text-to-image", prompt: "tampered prompt" } },
			}),
		).rejects.toThrow(/immutable/i);
	});
});

function safeTestDatabaseUrl(value: string | undefined): string {
	if (!value) throw new Error("TEST_DATABASE_URL is required");
	const parsed = new URL(value);
	const safeDatabase =
		parsed.pathname === "/ai_media_foundation_test" ||
		/^\/ezpic_[a-z0-9_]+_test$/.test(parsed.pathname);
	if (
		parsed.hostname !== "127.0.0.1" ||
		(parsed.port !== "55432" && !isExplicitVideoVerificationTarget(parsed)) ||
		!safeDatabase
	) {
		throw new Error("TEST_DATABASE_URL must target the disposable local media test database");
	}
	return value;
}
