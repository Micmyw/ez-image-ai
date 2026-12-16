import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { isExplicitVideoVerificationTarget } from "../../../../../tests/load/video-verification-target";
import type { ImageEditContext } from "../../../shared/image-edit-context";
import { createSnapshotReader } from "../../client";
import { PrismaClient } from "../../generated/client";
import { createCreditGrant } from "./credits";
import {
	findEligibleImageEditParentForOwner,
	getImageEditSessionForOwner,
	listImageEditSessionsForOwner,
} from "./edit-sessions";
import { getEditorJobInput, getEditorJobOutput, getEditorReference } from "./editor-source";
import { createGenerationJobTransaction } from "./jobs";
import {
	createModeratedGenerationQuoteTransaction,
	fingerprintGenerationQuoteSecurityPayload,
} from "./quotes";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const TEXT_RULE_VERSION = "pr5-text-rule-v1";
const ASSET_RULE_VERSION = "pr5-asset-rule-v1";
const ASSET_POLICY_VERSION = "pr5-asset-policy-v1";

describe("image edit session PostgreSQL transaction", () => {
	let client: PrismaClient;

	beforeAll(() => {
		client = new PrismaClient({
			adapter: new PrismaPg({ connectionString: safeTestDatabaseUrl(TEST_DATABASE_URL) }),
		});
	});

	afterAll(async () => client?.$disconnect());

	const current = {
		credits: 20n,
		productKey: "image-gpt-image-2",
		skuKey: "gpt-image-2-1k",
		aspectRatio: "3:2",
	};
	const verification = {
		provider: "test",
		ruleVersion: ASSET_RULE_VERSION,
		policyVersion: ASSET_POLICY_VERSION,
		now: new Date(),
	};

	it("restores each owner view in one statement, without a private prompt on edit-again or any revoked output", async () => {
		const f = await createRootFixture(client, current);
		const { job } = await createRootEdit(client, f);
		const output = await completeWithApprovedOutput(client, job.id, f.ownerId);
		const owner = { ownerId: f.ownerId, verification };
		const request = { ...owner, jobId: job.id, assetId: output.id, parent: true };
		const reader = createSnapshotReader(safeTestDatabaseUrl(TEST_DATABASE_URL));
		const read = vi.spyOn(reader, "$queryRaw");
		try {
			const input = await getEditorJobInput(request, reader);
			expect(input).toMatchObject({
				inputSnapshot: {
					kind: "image-to-image",
					sourceAssetId: f.assetId,
					prompt: expect.any(String),
				},
				asset: { id: f.assetId, status: "READY" },
			});
			const result = await getEditorJobOutput(request, reader);
			expect(result).toMatchObject({
				inputSnapshot: { skuKey: current.skuKey, aspectRatio: current.aspectRatio },
				asset: { id: output.id, status: "READY" },
			});
			expect(JSON.stringify(result)).not.toMatch(
				/prompt|objectKey|sourceAssetId|editContext|provider|price/i,
			);
			expect(await getEditorReference(request, reader)).toMatchObject({ id: output.id });
			const list = await listImageEditSessionsForOwner({ ...owner, ownerType: "USER" }, reader);
			const detail = { ...owner, ownerType: "USER" as const, sessionId: list.items[0].id };
			expect((await getImageEditSessionForOwner(detail, reader))?.jobs[0]).toMatchObject({
				outputId: output.id,
			});
			expect(read).toHaveBeenCalledTimes(5);
			for (const changed of [
				{ parent: false },
				{ assetId: f.assetId },
				{ assetId: "absent" },
				{ ownerId: "other" },
				{ verification: { ...verification, policyVersion: "superseded" } },
			])
				expect(await getEditorJobOutput({ ...request, ...changed }, reader)).toBeNull();
			expect(await getEditorJobInput({ ...request, ownerId: "other" }, reader)).toBeNull();
			expect(await getEditorReference({ ...request, ownerId: "other" }, reader)).toBeNull();
			await client.generationJobAsset.updateMany({
				where: { jobId: job.id, role: "OUTPUT" },
				data: { assetChecksum: "0".repeat(64) },
			});
			expect(await getEditorJobOutput(request, reader)).toBeNull();
			await client.generationJobAsset.updateMany({
				where: { jobId: job.id, role: "OUTPUT" },
				data: { assetChecksum: output.checksum! },
			});
			await client.moderationReview.create({
				data: {
					targetType: "QUOTE",
					targetId: f.quoteId,
					provider: "test",
					stage: "PROMPT",
					status: "REJECTED",
					attemptEpoch: "test",
					lastErrorCode: "test",
					firstFailureAt: new Date(),
					lastFailureAt: new Date(),
				},
			});
			expect(await getEditorJobOutput(request, reader)).toBeNull();
			expect(await getEditorReference(request, reader)).toBeNull();
			expect((await getImageEditSessionForOwner(detail, reader))?.jobs[0].outputId).toBeNull();
		} finally {
			await reader.$disconnect();
		}
	});

	it("only asks the hub about a confirmed direct attempt, then reads the imported output before archival", async () => {
		const f = await createRootFixture(client, current);
		const { job } = await createRootEdit(client, f);
		await client.generationJob.update({
			where: { id: job.id },
			data: { status: "PROVIDER_RUNNING" },
		});
		const assetId = crypto.randomUUID();
		const request = { ownerId: f.ownerId, jobId: job.id, assetId, verification, parent: true };
		const read = () => getEditorJobOutput(request, client);
		expect(await read()).toBeNull();
		const attempt = await client.generationAttempt.create({
			data: {
				jobId: job.id,
				attemptNumber: 1,
				provider: "kie",
				providerModelId: "test",
				providerTaskId: crypto.randomUUID(),
				status: "RUNNING",
				requestSnapshot: { directOutputReview: false },
			},
		});
		expect(await read()).toBeNull();
		await client.generationAttempt.update({
			where: { id: attempt.id },
			data: { requestSnapshot: { directOutputReview: true }, uncertainSubmission: true },
		});
		expect(await read()).toBeNull();
		await client.generationAttempt.update({
			where: { id: attempt.id },
			data: { uncertainSubmission: false },
		});
		expect(await read()).toMatchObject({ asset: null, pending: true });
		const asset = await createReadyImageAsset(
			client,
			f.ownerId,
			"OUTPUT",
			"image/png",
			true,
			assetId,
		);
		expect(await read()).toBeNull();
		await bindOutputToJob(client, job.id, assetId, asset.checksum!);
		expect(await read()).toMatchObject({ asset: { id: assetId, status: "READY" }, pending: null });
		expect(await getEditorJobOutput({ ...request, assetId: "missing" }, client)).toBeNull();
		await client.mediaAsset.update({ where: { id: assetId }, data: { deleteAfter: new Date(0) } });
		expect(await read()).toBeNull();
	});

	it.each(["FINALIZING", "PROVIDER_PENDING", "PROVIDER_RUNNING"] as const)(
		"starts another edit from an approved provider original while parent %s and R2 archive remain unfinished",
		async (status) => {
			const f = await createRootFixture(client, { credits: 40n });
			const root = await createRootEdit(client, f);
			const output = await createReadyImageAsset(client, f.ownerId, "OUTPUT", "image/png", true);
			await bindOutputToJob(client, root.job.id, output.id, output.checksum!);
			await client.generationJob.update({
				where: { id: root.job.id },
				data: { status, terminalAt: null },
			});
			await client.mediaOutputOrigin.create({
				data: { assetId: output.id, url: "https://tempfile.aiquickdraw.com/original.png" },
			});
			const parent = await findEligibleImageEditParentForOwner(
				{
					ownerType: "USER",
					ownerId: f.ownerId,
					parentJobId: root.job.id,
					sourceAssetId: output.id,
				},
				client,
			);
			expect(parent).toMatchObject({ parentJobId: root.job.id, sourceAssetId: output.id });
			const child = await createChildFixture(client, {
				ownerId: f.ownerId,
				parentJobId: root.job.id,
				sourceAssetId: output.id,
				prompt: "Continue with the approved original",
			});
			const created = await createChildEdit(client, child);
			expect(
				await client.generationJob.findUnique({ where: { id: created.job.id } }),
			).toMatchObject({
				parentJobId: root.job.id,
			});
			expect(
				await client.mediaOutputOrigin.findUnique({ where: { assetId: output.id } }),
			).toMatchObject({ archiveState: "PENDING" });
			expect(
				await findEligibleImageEditParentForOwner(
					{
						ownerType: "USER",
						ownerId: "other-owner",
						parentJobId: root.job.id,
						sourceAssetId: output.id,
					},
					client,
				),
			).toBeNull();
		},
	);

	it("commits the root session with the existing job transaction and rolls it all back on failure", async () => {
		const successful = await createRootFixture(client, { credits: 20n });
		const created = await createRootEdit(client, successful);
		const sessions = await client.imageEditSession.findMany({
			where: { ownerType: "USER", ownerId: successful.ownerId },
		});
		const storedJob = await client.generationJob.findUnique({
			where: { id: created.job.id },
			include: { assets: true, reservation: true },
		});
		const outboxCount = await client.outboxEvent.count({
			where: { aggregateType: "GENERATION_JOB", aggregateId: created.job.id },
		});

		expect(sessions).toHaveLength(1);
		expect(sessions[0]).toMatchObject({
			ownerType: "USER",
			ownerId: successful.ownerId,
			rootAssetId: successful.assetId,
			title: null,
		});
		expect(storedJob).toMatchObject({
			editSessionId: sessions[0]?.id,
			parentJobId: null,
			reservation: { status: "ACTIVE", amount: 4n },
			assets: [{ assetId: successful.assetId, role: "INPUT", position: 0 }],
		});
		expect(outboxCount).toBe(1);

		const insufficient = await createRootFixture(client, { credits: 0n });
		const outboxBeforeFailure = await client.outboxEvent.count();
		const ledgerBeforeFailure = await client.creditLedgerEntry.count();
		await expect(createRootEdit(client, insufficient)).rejects.toThrow(/credit/i);
		expect(
			await client.imageEditSession.count({
				where: { ownerType: "USER", ownerId: insufficient.ownerId },
			}),
		).toBe(0);
		expect(
			await client.generationJob.count({
				where: { ownerType: "USER", ownerId: insufficient.ownerId },
			}),
		).toBe(0);
		expect(await client.outboxEvent.count()).toBe(outboxBeforeFailure);
		expect(await client.creditLedgerEntry.count()).toBe(ledgerBeforeFailure);
	});

	it("creates a root edit job for a current Kie product without dropping its exact SKU", async () => {
		const fixture = await createRootFixture(client, {
			credits: 20n,
			productKey: "image-gpt-image-2",
			skuKey: "gpt-image-2-4k",
			aspectRatio: "16:9",
		});

		const created = await createRootEdit(client, fixture);
		const storedJob = await client.generationJob.findUniqueOrThrow({
			where: { id: created.job.id },
			select: { productKey: true, inputSnapshot: true, editSessionId: true },
		});

		expect(storedJob).toMatchObject({
			productKey: "image-gpt-image-2",
			inputSnapshot: {
				kind: "image-to-image",
				skuKey: "gpt-image-2-4k",
				aspectRatio: "16:9",
			},
		});
		expect(storedJob.editSessionId).toEqual(expect.any(String));
	});

	it("hides a foreign root and distinguishes an owned asset that is not ready", async () => {
		const caller = await createRootFixture(client, { credits: 20n });
		const foreign = await createReadyImageAsset(client, `foreign-${crypto.randomUUID()}`, "INPUT");
		const foreignQuote = await createApprovedQuote(client, caller.ownerId, foreign.id);

		await expect(
			createRootEdit(client, {
				...caller,
				assetId: foreign.id,
				quoteId: foreignQuote.id,
				idempotencyKey: `foreign-root-${crypto.randomUUID()}`,
			}),
		).rejects.toThrow("NOT_FOUND");

		const notReadyAsset = await createReadyImageAsset(client, caller.ownerId, "INPUT");
		await client.mediaAsset.update({
			where: { id: notReadyAsset.id },
			data: { status: "VERIFYING" },
		});
		const notReadyQuote = await createApprovedQuote(client, caller.ownerId, notReadyAsset.id);

		await expect(
			createRootEdit(client, {
				...caller,
				assetId: notReadyAsset.id,
				quoteId: notReadyQuote.id,
				idempotencyKey: `not-ready-root-${crypto.randomUUID()}`,
			}),
		).rejects.toThrow("ASSET_NOT_READY");
	});

	it("requires the root asset to be frozen in the reviewed quote", async () => {
		const f = await createRootFixture(client, { credits: 20n });
		const unbound = await createApprovedQuote(client, f.ownerId, f.assetId, "unbound", null);
		await expect(createRootEdit(client, { ...f, quoteId: unbound.id })).rejects.toThrow(
			"NOT_FOUND",
		);
		expect(await client.imageEditSession.count({ where: { ownerId: f.ownerId } })).toBe(0);
		expect(await client.generationJob.count({ where: { ownerId: f.ownerId } })).toBe(0);
	});
	it("replays one root confirmation without creating a second session or job", async () => {
		const fixture = await createRootFixture(client, { credits: 20n });
		const first = await createRootEdit(client, fixture);
		const replay = await createRootEdit(client, fixture);

		expect(replay).toMatchObject({
			replayed: true,
			job: { id: first.job.id },
		});
		expect(await client.imageEditSession.count({ where: { ownerId: fixture.ownerId } })).toBe(1);
		expect(await client.generationJob.count({ where: { ownerId: fixture.ownerId } })).toBe(1);
	});

	it("retries a failed root as another root version in the existing session", async () => {
		const fixture = await createRootFixture(client, { credits: 40n });
		const original = await createRootEdit(client, fixture);
		await client.generationJob.update({
			where: { id: original.job.id },
			data: { status: "FAILED", terminalAt: new Date() },
		});
		const session = await client.imageEditSession.findFirstOrThrow({
			where: { ownerType: "USER", ownerId: fixture.ownerId },
		});
		const quote = await createApprovedQuote(
			client,
			fixture.ownerId,
			fixture.assetId,
			"retry the failed root",
			{
				kind: "ROOT_RETRY",
				editSessionId: session.id,
				rootAssetId: fixture.assetId,
			},
		);
		const retryInput = {
			ownerType: "USER" as const,
			ownerId: fixture.ownerId,
			submittedByUserId: fixture.ownerId,
			quoteId: quote.id,
			idempotencyKey: `pr5-root-retry-${crypto.randomUUID()}`,
			inputAssetIds: [fixture.assetId],
			expectedModerationRuleVersion: TEXT_RULE_VERSION,
			expectedAssetModerationRuleVersion: ASSET_RULE_VERSION,
			expectedAssetModerationPolicyVersion: ASSET_POLICY_VERSION,
			edit: {
				kind: "ROOT_RETRY" as const,
				editSessionId: session.id,
				rootAssetId: fixture.assetId,
			},
		};

		const retried = await createGenerationJobTransaction(retryInput as never, client);
		const replay = await createGenerationJobTransaction(retryInput as never, client);
		const stored = await client.generationJob.findUniqueOrThrow({
			where: { id: retried.job.id },
			include: { reservation: true },
		});

		expect(replay).toMatchObject({ replayed: true, job: { id: retried.job.id } });
		expect(stored).toMatchObject({
			editSessionId: session.id,
			parentJobId: null,
			reservation: { status: "ACTIVE", amount: 4n },
		});
		expect(stored.inputSnapshot).toEqual({
			kind: "image-to-image",
			prompt: "retry the failed root",
			sourceAssetId: fixture.assetId,
		});
		expect(await client.imageEditSession.count({ where: { ownerId: fixture.ownerId } })).toBe(1);
		expect(await client.generationJob.count({ where: { ownerId: fixture.ownerId } })).toBe(2);
		expect(
			await client.outboxEvent.count({
				where: { aggregateType: "GENERATION_JOB", aggregateId: retried.job.id },
			}),
		).toBe(1);
	});

	it("normalizes concurrent root confirmation replay to one session and one job", async () => {
		const fixture = await createRootFixture(client, { credits: 20n });
		const results = await Promise.all([
			createRootEdit(client, fixture),
			createRootEdit(client, fixture),
		]);

		expect(new Set(results.map(({ job }) => job.id))).toHaveProperty("size", 1);
		expect(results.filter(({ replayed }) => replayed)).toHaveLength(1);
		expect(await client.imageEditSession.count({ where: { ownerId: fixture.ownerId } })).toBe(1);
		expect(await client.generationJob.count({ where: { ownerId: fixture.ownerId } })).toBe(1);
	});

	it("keeps three rounds and an older-version branch in one audited session", async () => {
		const rootFixture = await createRootFixture(client, { credits: 100n });
		const root = await createRootEdit(client, rootFixture);
		const rootOutput = await completeWithApprovedOutput(client, root.job.id, rootFixture.ownerId);
		const rootSession = await client.imageEditSession.findFirstOrThrow({
			where: { ownerId: rootFixture.ownerId },
		});
		await client.imageEditSession.update({
			where: { id: rootSession.id },
			data: { updatedAt: new Date("2020-01-01T00:00:00.000Z") },
		});

		const childOne = await createChildFixture(client, {
			ownerId: rootFixture.ownerId,
			parentJobId: root.job.id,
			sourceAssetId: rootOutput.id,
			prompt: "second version prompt",
		});
		const createdChildOne = await createChildEdit(client, childOne);
		const childOneOutput = await completeWithApprovedOutput(
			client,
			createdChildOne.job.id,
			rootFixture.ownerId,
		);
		const childTwo = await createChildFixture(client, {
			ownerId: rootFixture.ownerId,
			parentJobId: createdChildOne.job.id,
			sourceAssetId: childOneOutput.id,
			prompt: "third version prompt",
		});
		const createdChildTwo = await createChildEdit(client, childTwo);

		const branch = await createChildFixture(client, {
			ownerId: rootFixture.ownerId,
			parentJobId: root.job.id,
			sourceAssetId: rootOutput.id,
			prompt: "branch from the first result",
		});
		const createdBranch = await createChildEdit(client, branch);
		const jobIds = [
			root.job.id,
			createdChildOne.job.id,
			createdChildTwo.job.id,
			createdBranch.job.id,
		];
		const session = await client.imageEditSession.findUniqueOrThrow({
			where: { id: rootSession.id },
			include: {
				jobs: {
					where: { id: { in: jobIds } },
					include: { assets: true, reservation: true },
				},
			},
		});
		const byId = new Map(session.jobs.map((job) => [job.id, job]));

		expect(session.updatedAt.getTime()).toBeGreaterThan(
			new Date("2020-01-01T00:00:00.000Z").getTime(),
		);
		expect(session.jobs).toHaveLength(4);
		expect(byId.get(root.job.id)).toMatchObject({
			editSessionId: session.id,
			parentJobId: null,
		});
		expect(byId.get(createdChildOne.job.id)).toMatchObject({
			editSessionId: session.id,
			parentJobId: root.job.id,
			assets: expect.arrayContaining([
				expect.objectContaining({ role: "INPUT", assetId: rootOutput.id }),
			]),
		});
		expect(byId.get(createdChildTwo.job.id)).toMatchObject({
			editSessionId: session.id,
			parentJobId: createdChildOne.job.id,
			assets: expect.arrayContaining([
				expect.objectContaining({ role: "INPUT", assetId: childOneOutput.id }),
			]),
		});
		expect(byId.get(createdBranch.job.id)).toMatchObject({
			editSessionId: session.id,
			parentJobId: root.job.id,
			assets: expect.arrayContaining([
				expect.objectContaining({ role: "INPUT", assetId: rootOutput.id }),
			]),
		});
		expect(new Set(session.jobs.map(({ quoteId }) => quoteId))).toHaveProperty("size", 4);
		expect(new Set(session.jobs.map(({ idempotencyKey }) => idempotencyKey))).toHaveProperty(
			"size",
			4,
		);
		expect(session.jobs.every(({ reservation }) => reservation?.status === "ACTIVE")).toBe(true);
		expect(
			await client.outboxEvent.count({
				where: { aggregateType: "GENERATION_JOB", aggregateId: { in: jobIds } },
			}),
		).toBe(4);
	});

	it("normalizes concurrent child confirmation replay without duplicating a version", async () => {
		const rootFixture = await createRootFixture(client, { credits: 40n });
		const root = await createRootEdit(client, rootFixture);
		const rootOutput = await completeWithApprovedOutput(client, root.job.id, rootFixture.ownerId);
		const child = await createChildFixture(client, {
			ownerId: rootFixture.ownerId,
			parentJobId: root.job.id,
			sourceAssetId: rootOutput.id,
			prompt: "one child confirmation",
		});

		const results = await Promise.all([
			createChildEdit(client, child),
			createChildEdit(client, child),
		]);
		const session = await client.imageEditSession.findFirstOrThrow({
			where: { ownerId: rootFixture.ownerId },
			include: { jobs: true },
		});

		expect(new Set(results.map(({ job }) => job.id))).toHaveProperty("size", 1);
		expect(results.filter(({ replayed }) => replayed)).toHaveLength(1);
		expect(session.jobs).toHaveLength(2);
		expect(session.jobs.filter(({ parentJobId }) => parentJobId === root.job.id)).toHaveLength(1);
	});

	it("rejects a child session binding that differs from the quote-frozen context", async () => {
		const fixture = await createRootFixture(client, { credits: 40n });
		const parent = await createRootEdit(client, fixture);
		const output = await completeWithApprovedOutput(client, parent.job.id, fixture.ownerId);
		const child = await createChildFixture(client, {
			ownerId: fixture.ownerId,
			parentJobId: parent.job.id,
			sourceAssetId: output.id,
			prompt: "keep the quoted session binding",
		});

		await expect(
			createChildEdit(client, {
				...child,
				editSessionId: `session-replaced-${crypto.randomUUID()}`,
			}),
		).rejects.toThrow("NOT_FOUND");
		expect(await client.generationJob.count({ where: { ownerId: fixture.ownerId } })).toBe(1);
	});

	it("keeps frozen edit metadata private to the quote instead of the provider job input", async () => {
		const fixture = await createRootFixture(client, { credits: 40n });
		const parent = await createRootEdit(client, fixture);
		const output = await completeWithApprovedOutput(client, parent.job.id, fixture.ownerId);
		const prompt = "do not expose the server edit context";
		const child = await createChildFixture(client, {
			ownerId: fixture.ownerId,
			parentJobId: parent.job.id,
			sourceAssetId: output.id,
			prompt,
		});
		const created = await createChildEdit(client, child);
		const [quote, job] = await Promise.all([
			client.generationQuote.findUniqueOrThrow({ where: { id: child.quoteId } }),
			client.generationJob.findUniqueOrThrow({ where: { id: created.job.id } }),
		]);

		expect(quote.inputSnapshot).toMatchObject({
			editContext: {
				kind: "CHILD",
				parentJobId: parent.job.id,
				editSessionId: child.editSessionId,
				sourceAssetId: output.id,
			},
		});
		expect(job.inputSnapshot).toEqual({
			kind: "image-to-image",
			prompt,
			sourceAssetId: output.id,
		});
	});

	it("rejects a failed parent even when it still has an approved output", async () => {
		const fixture = await createRootFixture(client, { credits: 40n });
		const parent = await createRootEdit(client, fixture);
		const output = await completeWithApprovedOutput(client, parent.job.id, fixture.ownerId);
		await client.generationJob.update({
			where: { id: parent.job.id },
			data: { status: "FAILED" },
		});
		const child = await createChildFixture(client, {
			ownerId: fixture.ownerId,
			parentJobId: parent.job.id,
			sourceAssetId: output.id,
			prompt: "must not edit a failed version",
		});

		await expect(createChildEdit(client, child)).rejects.toThrow("NOT_FOUND");
	});

	it("rejects a parent that does not own the selected output binding", async () => {
		const fixture = await createRootFixture(client, { credits: 40n });
		const parent = await createRootEdit(client, fixture);
		await client.generationJob.update({
			where: { id: parent.job.id },
			data: { status: "SUCCEEDED", terminalAt: new Date() },
		});
		const unrelated = await createReadyImageAsset(client, fixture.ownerId, "OUTPUT");
		const child = await createChildFixture(client, {
			ownerId: fixture.ownerId,
			parentJobId: parent.job.id,
			sourceAssetId: unrelated.id,
			prompt: "must use the selected parent output",
		});

		await expect(createChildEdit(client, child)).rejects.toThrow("NOT_FOUND");
	});

	it("rejects a parent output whose latest moderation result is not approved", async () => {
		const fixture = await createRootFixture(client, { credits: 40n });
		const parent = await createRootEdit(client, fixture);
		const output = await createRejectedImageAsset(client, fixture.ownerId);
		await bindOutputToJob(client, parent.job.id, output.id, output.checksum!);
		await client.generationJob.update({
			where: { id: parent.job.id },
			data: { status: "SUCCEEDED", terminalAt: new Date() },
		});
		const child = await createChildFixture(client, {
			ownerId: fixture.ownerId,
			parentJobId: parent.job.id,
			sourceAssetId: output.id,
			prompt: "must not reuse an unapproved output",
		});

		await expect(createChildEdit(client, child)).rejects.toThrow("NOT_FOUND");
	});

	it("rejects a deleted parent output with a non-disclosing error", async () => {
		const fixture = await createRootFixture(client, { credits: 40n });
		const parent = await createRootEdit(client, fixture);
		const output = await completeWithApprovedOutput(client, parent.job.id, fixture.ownerId);
		await client.mediaAsset.update({
			where: { id: output.id },
			data: { status: "DELETED", deletedAt: new Date() },
		});
		const child = await createChildFixture(client, {
			ownerId: fixture.ownerId,
			parentJobId: parent.job.id,
			sourceAssetId: output.id,
			prompt: "must not reuse a deleted output",
		});

		await expect(createChildEdit(client, child)).rejects.toThrow("NOT_FOUND");
	});

	it("rejects a non-image output from public edit-session flow", async () => {
		const fixture = await createRootFixture(client, { credits: 40n });
		const parent = await createRootEdit(client, fixture);
		const output = await createReadyImageAsset(client, fixture.ownerId, "OUTPUT", "video/mp4");
		await bindOutputToJob(client, parent.job.id, output.id, output.checksum!);
		await client.generationJob.update({
			where: { id: parent.job.id },
			data: { status: "SUCCEEDED", terminalAt: new Date() },
		});
		const child = await createChildFixture(client, {
			ownerId: fixture.ownerId,
			parentJobId: parent.job.id,
			sourceAssetId: output.id,
			prompt: "must remain image-only",
		});

		await expect(createChildEdit(client, child)).rejects.toThrow("NOT_FOUND");
	});

	it("does not let one user attach a child to another user's session", async () => {
		const owner = await createRootFixture(client, { credits: 40n });
		const parent = await createRootEdit(client, owner);
		await completeWithApprovedOutput(client, parent.job.id, owner.ownerId);
		const attacker = await createRootFixture(client, { credits: 40n });
		const child = await createChildFixture(client, {
			ownerId: attacker.ownerId,
			parentJobId: parent.job.id,
			sourceAssetId: attacker.assetId,
			prompt: "must not cross tenant boundaries",
		});

		await expect(createChildEdit(client, child)).rejects.toThrow("NOT_FOUND");
	});
});

interface RootFixture {
	ownerId: string;
	assetId: string;
	quoteId: string;
	idempotencyKey: string;
}

interface ChildFixture {
	ownerId: string;
	parentJobId: string;
	editSessionId: string;
	sourceAssetId: string;
	quoteId: string;
	idempotencyKey: string;
}

async function createRootFixture(
	client: PrismaClient,
	input: {
		credits: bigint;
		productKey?: string;
		skuKey?: string;
		aspectRatio?: string;
	},
): Promise<RootFixture> {
	const suffix = crypto.randomUUID();
	const ownerId = `pr5-root-${suffix}`;
	const account = await client.creditAccount.create({ data: { ownerType: "USER", ownerId } });
	if (input.credits > 0n) {
		await createCreditGrant(
			{
				accountId: account.id,
				amount: input.credits,
				referenceKey: `pr5-root-grant-${suffix}`,
			},
			client,
		);
	}
	const asset = await createReadyImageAsset(client, ownerId, "INPUT");
	const quote = await createApprovedQuote(client, ownerId, asset.id, undefined, undefined, {
		productKey: input.productKey,
		skuKey: input.skuKey,
		aspectRatio: input.aspectRatio,
	});
	return {
		ownerId,
		assetId: asset.id,
		quoteId: quote.id,
		idempotencyKey: `pr5-root-confirm-${suffix}`,
	};
}

async function createRootEdit(client: PrismaClient, fixture: RootFixture) {
	return createGenerationJobTransaction(
		{
			ownerType: "USER",
			ownerId: fixture.ownerId,
			submittedByUserId: fixture.ownerId,
			quoteId: fixture.quoteId,
			idempotencyKey: fixture.idempotencyKey,
			inputAssetIds: [fixture.assetId],
			expectedModerationRuleVersion: TEXT_RULE_VERSION,
			expectedAssetModerationRuleVersion: ASSET_RULE_VERSION,
			expectedAssetModerationPolicyVersion: ASSET_POLICY_VERSION,
			edit: { kind: "ROOT", rootAssetId: fixture.assetId },
		} as Parameters<typeof createGenerationJobTransaction>[0],
		client,
	);
}

async function createChildFixture(
	client: PrismaClient,
	input: { ownerId: string; parentJobId: string; sourceAssetId: string; prompt: string },
): Promise<ChildFixture> {
	const parent = await client.generationJob.findUniqueOrThrow({
		where: { id: input.parentJobId },
		select: { editSessionId: true },
	});
	if (!parent.editSessionId) throw new Error("Test parent has no edit session");
	const quote = await createApprovedQuote(
		client,
		input.ownerId,
		input.sourceAssetId,
		input.prompt,
		{
			kind: "CHILD",
			parentJobId: input.parentJobId,
			editSessionId: parent.editSessionId,
			sourceAssetId: input.sourceAssetId,
		},
	);
	return {
		...input,
		editSessionId: parent.editSessionId,
		quoteId: quote.id,
		idempotencyKey: `pr5-child-confirm-${crypto.randomUUID()}`,
	};
}

async function createChildEdit(client: PrismaClient, fixture: ChildFixture) {
	return createGenerationJobTransaction(
		{
			ownerType: "USER",
			ownerId: fixture.ownerId,
			submittedByUserId: fixture.ownerId,
			quoteId: fixture.quoteId,
			idempotencyKey: fixture.idempotencyKey,
			inputAssetIds: [fixture.sourceAssetId],
			expectedModerationRuleVersion: TEXT_RULE_VERSION,
			expectedAssetModerationRuleVersion: ASSET_RULE_VERSION,
			expectedAssetModerationPolicyVersion: ASSET_POLICY_VERSION,
			edit: {
				kind: "CHILD",
				parentJobId: fixture.parentJobId,
				editSessionId: fixture.editSessionId,
				sourceAssetId: fixture.sourceAssetId,
			},
		} as Parameters<typeof createGenerationJobTransaction>[0],
		client,
	);
}

async function completeWithApprovedOutput(client: PrismaClient, jobId: string, ownerId: string) {
	const output = await createReadyImageAsset(client, ownerId, "OUTPUT");
	await bindOutputToJob(client, jobId, output.id, output.checksum!);
	await client.generationJob.update({
		where: { id: jobId },
		data: { status: "SUCCEEDED", terminalAt: new Date() },
	});
	return output;
}

async function createApprovedQuote(
	client: PrismaClient,
	ownerId: string,
	sourceAssetId: string,
	prompt = `edit ${crypto.randomUUID()}`,
	editContext: ImageEditContext | null = { kind: "ROOT", rootAssetId: sourceAssetId },
	options: { productKey?: string; skuKey?: string; aspectRatio?: string } = {},
) {
	const input = {
		ownerType: "USER" as const,
		ownerId,
		submittedByUserId: ownerId,
		productKey: options.productKey ?? "image-fast",
		catalogVersion: "pr5-catalog-v1",
		pricingVersion: "pr5-pricing-v1",
		credits: 4n,
		costMicros: 0n,
		inputSnapshot: {
			kind: "image-to-image",
			prompt,
			sourceAssetId,
			...(options.skuKey ? { skuKey: options.skuKey } : {}),
			...(options.aspectRatio ? { aspectRatio: options.aspectRatio } : {}),
			...(editContext ? { editContext } : {}),
		},
		pricingSnapshot: {},
		expiresAt: new Date(Date.now() + 60 * 60_000),
	};
	return createModeratedGenerationQuoteTransaction(
		{
			...input,
			moderation: {
				decision: "ALLOW",
				provider: "test",
				ruleVersion: TEXT_RULE_VERSION,
				reasonCode: "TEST_ALLOW",
				inputFingerprint: fingerprintGenerationQuoteSecurityPayload(input),
			},
		},
		client,
	);
}

async function createReadyImageAsset(
	client: PrismaClient,
	ownerId: string,
	kind: "INPUT" | "OUTPUT",
	mimeType = "image/png",
	providerOriginal = false,
	suffix = crypto.randomUUID(),
) {
	const checksum = suffix.replaceAll("-", "").repeat(2);
	const validUntil = new Date(Date.now() + 60 * 60_000);
	const asset = await client.mediaAsset.create({
		data: {
			...(providerOriginal ? { id: suffix } : {}),
			ownerType: "USER",
			ownerId,
			kind,
			status: "VERIFYING",
			objectKey: providerOriginal
				? `provider-original-v1/users/${ownerId}/assets/${suffix}/original.png`
				: `users/${ownerId}/pr5/${suffix}`,
			mimeType,
			byteSize: 128n,
			checksum,
			verificationGeneration: 1,
			verificationAttemptCount: 1,
			verificationProvider: "test",
			verificationRuleVersion: ASSET_RULE_VERSION,
			verificationPolicyVersion: ASSET_POLICY_VERSION,
			verificationValidUntil: validUntil,
		},
	});
	await client.assetModerationResult.create({
		data: {
			assetId: asset.id,
			assetChecksum: checksum,
			verificationGeneration: 1,
			attemptNumber: 1,
			evidenceKind: kind,
			provider: "test",
			ruleVersion: ASSET_RULE_VERSION,
			policyVersion: ASSET_POLICY_VERSION,
			status: "APPROVED",
			reasonCode: "TEST_ALLOW",
			categories: {},
			rawEnvelope: {},
			validUntil,
		},
	});
	return client.mediaAsset.update({ where: { id: asset.id }, data: { status: "READY" } });
}

async function createRejectedImageAsset(client: PrismaClient, ownerId: string) {
	const suffix = crypto.randomUUID();
	const checksum = suffix.replaceAll("-", "").repeat(2);
	const asset = await client.mediaAsset.create({
		data: {
			ownerType: "USER",
			ownerId,
			kind: "OUTPUT",
			status: "VERIFYING",
			objectKey: `users/${ownerId}/pr5/rejected-${suffix}`,
			mimeType: "image/png",
			byteSize: 128n,
			checksum,
			verificationGeneration: 1,
			verificationAttemptCount: 1,
			verificationProvider: "test",
			verificationRuleVersion: ASSET_RULE_VERSION,
			verificationPolicyVersion: ASSET_POLICY_VERSION,
		},
	});
	await client.assetModerationResult.create({
		data: {
			assetId: asset.id,
			assetChecksum: checksum,
			verificationGeneration: 1,
			attemptNumber: 1,
			evidenceKind: "OUTPUT",
			provider: "test",
			ruleVersion: ASSET_RULE_VERSION,
			policyVersion: ASSET_POLICY_VERSION,
			status: "REJECTED",
			reasonCode: "TEST_REJECT",
			categories: {},
			rawEnvelope: {},
		},
	});
	return client.mediaAsset.update({
		where: { id: asset.id },
		data: { status: "QUARANTINED" },
	});
}

async function bindOutputToJob(
	client: PrismaClient,
	jobId: string,
	assetId: string,
	assetChecksum: string,
) {
	await client.generationJobAsset.create({
		data: { jobId, assetId, assetChecksum, role: "OUTPUT", position: 0 },
	});
}

function safeTestDatabaseUrl(value: string | undefined): string {
	if (!value) throw new Error("TEST_DATABASE_URL is required");
	const parsed = new URL(value);
	if (
		!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
		(parsed.port !== "55432" && !isExplicitVideoVerificationTarget(parsed)) ||
		!/(^|[_-])(test|testing)([_-]|$)/.test(parsed.pathname.slice(1).toLowerCase())
	) {
		throw new Error("TEST_DATABASE_URL must target the disposable PR 5 database");
	}
	return value;
}
