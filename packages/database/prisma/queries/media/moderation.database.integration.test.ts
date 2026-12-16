import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isExplicitVideoVerificationTarget } from "../../../../../tests/load/video-verification-target";
import { isDatabaseUniqueConflict } from "../../../shared/transaction-errors";
import {
	createLazyDatabaseClient,
	createSnapshotReader,
	createRuntimeDatabaseClient,
	runWithDatabaseClient,
} from "../../client";
import { PrismaClient } from "../../generated/client";
import { recordBlockedPromptAttempt } from "./blocked-prompt";
import {
	createModeratedGenerationQuoteTransaction,
	findGenerationSubmissionQuote,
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

	async function readRejection(input: {
		userId: string;
		prompt: string;
		provider: string;
		ruleVersion: string;
	}) {
		const result = await findGenerationSubmissionQuote(
			input.userId,
			crypto.randomUUID(),
			client,
			"image-minimax-h3",
			{
				action: "media:quote",
				leaseId: crypto.randomUUID(),
				fingerprint: "test-fingerprint",
				checkDuplicate: false,
				...input,
			},
		);
		expect(result.quote).toBeNull();
		return result.recentRejection;
	}

	it.each(["clean", "incident", "history", "retry"] as const)(
		"records a denied prompt once through request SQL (%s)",
		async (state) => {
			const url = safeTestDatabaseUrl(TEST_DATABASE_URL);
			const reader = createSnapshotReader(url);
			let initialized = 0;
			const request = createLazyDatabaseClient(() => {
				if (state === "clean" || state === "incident") throw new Error("UNEXPECTED_PRISMA_START");
				initialized++;
				return createRuntimeDatabaseClient(url, undefined, { pool: reader.getPool() });
			});
			const userId = crypto.randomUUID();
			const inputFingerprint = crypto.randomUUID();
			const provider = "test-" + userId;
			const now = new Date();
			const verdict = {
				decision: "REJECT" as const,
				reasonCode: "SEEAPI_TEXT_CONTENT_NOT_ALLOWED",
				provider,
				ruleVersion: "test",
				inputFingerprint,
				retry: {
					failures: state === "retry" ? 1 : 0,
					lastErrorCode: "MODERATION_NETWORK_ERROR",
					startedAt: now.toISOString(),
					lastFailureAt: now.toISOString(),
				},
			};
			const stage = {
				provider,
				stage: "TEXT",
				lastErrorCode: "MODERATION_NETWORK_ERROR",
				firstFailureAt: now,
				lastFailureAt: now,
			};
			const target = { targetType: "TEXT_ATTEMPT", targetId: inputFingerprint };
			if (state === "incident")
				await client.moderationIncident.create({
					data: { ...stage, activeKey: provider + ":TEXT", failureCount: 1 },
				});
			if (state === "history")
				await client.moderationReview.create({
					data: { ...stage, ...target, attemptEpoch: "previous", status: "RETRYING" },
				});
			try {
				await runWithDatabaseClient(
					request,
					() =>
						recordBlockedPromptAttempt(
							verdict,
							{ userId, prompt: "test", productKey: "image-minimax-h3", sourceAssetId: null },
							request,
						),
					reader,
				);
				expect(initialized).toBe(state === "clean" || state === "incident" ? 0 : 1);
				expect(await client.auditLog.findMany({ where: { actorUserId: userId } })).toMatchObject([
					{ action: "MEDIA_TEXT_MODERATION_BLOCKED", after: verdict, metadata: { prompt: "test" } },
				]);
				expect(await client.generationQuote.count({ where: { ownerId: userId } })).toBe(0);
				const reviews = await client.moderationReview.findMany({ where: target });
				expect(reviews).toMatchObject(
					state === "history" ? [{ status: "REJECTED", version: 1 }] : [],
				);
				const incidents = await client.moderationIncident.findMany({ where: { provider } });
				expect(incidents).toMatchObject(
					["incident", "retry"].includes(state) ? [{ status: "RECOVERED", failureCount: 1 }] : [],
				);
			} finally {
				await request.$disconnect().finally(() => reader.$disconnect());
			}
		},
	);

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
		expect(await readRejection(input)).toEqual(verdict);
		for (const change of [
			{ userId: crypto.randomUUID() },
			{ provider: "test" },
			{ ruleVersion: "rule-v2" },
			{ prompt: "Edit the café" },
			{ prompt: "edit  the café" },
			{ prompt: input.prompt.normalize("NFD") },
		]) {
			expect(await readRejection({ ...input, ...change })).toBeNull();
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
		expect(await readRejection(input)).toBeNull();
	});

	it("commits one immutable quote and one prompt-free audit under competing inserts", async () => {
		const user = crypto.randomUUID();
		const quote = {
			quoteId: crypto.randomUUID(),
			ownerType: "USER" as const,
			ownerId: user,
			submittedByUserId: user,
			productKey: "image-fast",
			catalogVersion: "c",
			pricingVersion: "p",
			credits: 8n,
			costMicros: 101n,
			inputSnapshot: { prompt: "sensitive draft" },
			pricingSnapshot: { sku: "one" },
			expiresAt: new Date(Date.now() + 60_000),
		};
		const moderation = {
			decision: "ALLOW" as const,
			provider: "test",
			ruleVersion: "test",
			reasonCode: "OK",
			inputFingerprint: fingerprintGenerationQuoteSecurityPayload(quote),
			evidence: { requestId: crypto.randomUUID() },
		};
		const write = () => createModeratedGenerationQuoteTransaction({ ...quote, moderation }, client);
		const results = await Promise.allSettled([write(), write()]);
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		for (const result of results) {
			if (result.status === "rejected") expect(isDatabaseUniqueConflict(result.reason)).toBe(true);
			else
				expect(result.value).toEqual({
					id: quote.quoteId,
					inputFingerprint: moderation.inputFingerprint,
					expiresAt: quote.expiresAt,
				});
		}
		const stored = await client.generationQuote.findUniqueOrThrow({ where: { id: quote.quoteId } });
		expect(fingerprintGenerationQuoteSecurityPayload(stored)).toBe(moderation.inputFingerprint);
		expect(
			await client.auditLog.findMany({
				where: {
					targetId: quote.quoteId,
					targetType: "GENERATION_QUOTE",
					action: "MEDIA_TEXT_MODERATION_ALLOWED",
				},
				select: { actorUserId: true, after: true, metadata: true },
			}),
		).toEqual([{ actorUserId: user, after: moderation, metadata: {} }]);
		const receipt = await findGenerationSubmissionQuote(
			user,
			quote.quoteId,
			client,
			quote.productKey,
			{
				action: "media:quote",
				leaseId: crypto.randomUUID(),
				fingerprint: "test-fingerprint",
				provider: moderation.provider,
				ruleVersion: moderation.ruleVersion,
				prompt: quote.inputSnapshot.prompt,
				checkDuplicate: false,
			},
		);
		expect(receipt.quote?.id).toBe(quote.quoteId);
		expect(receipt.recentRejection).toBeNull();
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
