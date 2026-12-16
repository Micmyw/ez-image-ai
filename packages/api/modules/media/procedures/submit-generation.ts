import { optionalGenerationJourneyRefsSchema } from "@repo/config/generation-journey";
import { generationQueueWait } from "@repo/database/media-dispatch-eligibility";
import { recordGrowthEvent } from "@repo/database/media-editor";
import { generationFundingSource } from "@repo/database/media-image-passes";
import { PromptConfirmationRequired } from "@repo/database/media-quotes";
import { mediaJobEventsAvailable } from "@repo/jobs/realtime/context";
import { persistGenerationJourneyConfirmation } from "@repo/utils/lib/generation-journey-server";
import { deferOrWait, type RequestDefer } from "@repo/utils/request-lifecycle";
import { z } from "zod";

import { protectedProcedure } from "../../../orpc/procedures";
import {
	dispatchCreatedGeneration,
	startCreatedGenerationDispatch,
} from "../lib/dispatch-created-job";
import { toMediaOrpcError } from "../lib/errors";
import { createFlowTiming, type FlowTiming } from "../lib/flow-timing";
import { openSubmission, readSubmissionQuote } from "../lib/generation-submission-identity";
import { createGenerationInputSchema, createQuoteInputSchema, jsonBigInt } from "../types";
import { createGenerationForUser } from "./create-generation";
import { createQuoteForUser } from "./create-quote";

export const submitGenerationInputSchema = createQuoteInputSchema.safeExtend({
	...createGenerationInputSchema.shape,
	journey: optionalGenerationJourneyRefsSchema,
	confirmDuplicate: z.literal(true).optional(),
});
type Input = z.infer<typeof submitGenerationInputSchema>;
interface Dependencies {
	findQuote: typeof readSubmissionQuote;
	createQuote: typeof createQuoteForUser;
	createJob: typeof createGenerationForUser;
	dispatch: typeof dispatchCreatedGeneration;
}
const defaults: Dependencies = {
	findQuote: readSubmissionQuote,
	createQuote: createQuoteForUser,
	createJob: createGenerationForUser,
	dispatch: dispatchCreatedGeneration,
};

export async function submitGenerationForUser(
	userId: string,
	input: Input,
	dependencies: Dependencies = defaults,
	timing: FlowTiming = createFlowTiming(),
	defer?: RequestDefer,
) {
	const { quoteId, fingerprint, rateLimitReceipt, existing, recover } = await openSubmission(
		userId,
		input,
		"media:generation",
		dependencies.findQuote,
		timing,
	);
	let quote;
	let result: Awaited<ReturnType<Dependencies["createJob"]>>;
	if (existing?.job) {
		// An accepted job keeps its frozen price, even if its quote has expired.
		quote = existing;
		result = replayedSubmission(existing);
	} else {
		try {
			const fresh = existing
				? null
				: await dependencies.createQuote(
						userId,
						input,
						undefined,
						{
							rateLimitReceipt,
							quoteId,
							fingerprint,
							expectedCredits: input.expectedCredits,
							mode: "submit",
						},
						timing,
					);
			const context = existing
				? { ownerId: existing.ownerId, quote: existing, rateLimitReceipt }
				: fresh?.admission;
			if (!context) throw new Error("NOT_FOUND");
			result = await dependencies.createJob(
				userId,
				{
					fundingSource: input.fundingSource ?? "CREDITS",
					quoteId,
					idempotencyKey: input.idempotencyKey,
					...(input.parentJobId ? { parentJobId: input.parentJobId } : {}),
				},
				context,
				undefined,
				timing,
			);
			quote = result.committedQuote ?? existing ?? fresh;
		} catch (error) {
			// Another request may have reserved the balance during either preflight
			// or commit. Recover only a matching accepted job, never start it again.
			const recovered = await recover();
			if (!recovered?.job) throw error;
			quote = recovered;
			result = replayedSubmission(recovered);
		}
	}
	if (!quote) throw new Error("NOT_FOUND");
	timing.bind({ jobId: result.job.id, assetId: result.verificationAssetId });
	if (result.continuationEventIds.length)
		await startCreatedGenerationDispatch(result, timing, defer, dependencies.dispatch);
	const fundingSource = generationFundingSource(quote.pricingSnapshot);
	const imagePassUnits = fundingSource === "IMAGE_PASS" ? 1 : 0;
	// The admission transaction is already the owner's first progress read.
	// Replays and advanced jobs still need a fresh authorized snapshot.
	return {
		job: {
			id: result.job.id,
			createdAt: result.job.createdAt.toISOString(),
			status: result.job.status,
			version: result.job.version,
			creditsReserved: jsonBigInt(result.job.creditsReserved),
			fundingSource,
			imagePassUnits,
		},
		replayed: result.replayed,
		...(!result.replayed &&
			result.job.status === "RESERVED" &&
			result.job.version === 0 && {
				progress: {
					ownerId: userId,
					observedAt: Date.now(),
					eventsEnabled: mediaJobEventsAvailable(),
					queueWait: result.notBefore ? generationQueueWait(new Date(result.notBefore)) : undefined,
					inputReferenceState: result.verificationAssetId
						? ("VERIFYING" as const)
						: input.input.kind === "image-to-image"
							? ("READY" as const)
							: null,
				},
			}),
		...(!result.replayed &&
			fundingSource === "CREDITS" &&
			result.creditUpdate && {
				creditUpdate: {
					ownerId: userId,
					version: result.creditUpdate.version,
					spendableCredits: jsonBigInt(result.creditUpdate.spendableCredits),
					reservedCredits: jsonBigInt(result.creditUpdate.reservedCredits),
				},
			}),
		quote: {
			id: quote.id,
			productKey: quote.productKey,
			credits: jsonBigInt(quote.credits),
			fundingSource,
			imagePassUnits,
			expiresAt: quote.expiresAt.toISOString(),
		},
	};
}

function replayedSubmission(
	quote: NonNullable<Awaited<ReturnType<Dependencies["findQuote"]>>>,
): Awaited<ReturnType<Dependencies["createJob"]>> {
	const job = quote.job;
	if (!job) throw new Error("NOT_FOUND");
	const fundingSource = generationFundingSource({ fundingSource: job.fundingSource });
	if (
		fundingSource !== generationFundingSource(quote.pricingSnapshot) ||
		(fundingSource === "IMAGE_PASS" && job.creditsReserved !== 0n)
	)
		throw new Error("GENERATION_FUNDING_CONFLICT");
	return {
		job: { ...job, fundingSource, imagePassUnits: fundingSource === "IMAGE_PASS" ? 1 : 0 },
		replayed: true,
		continuationEventIds: quote.continuationEventIds,
	};
}

export const submitGeneration = protectedProcedure
	.route({ method: "POST", path: "/media/generations/submit", tags: ["Media"] })
	.input(submitGenerationInputSchema)
	.handler(
		async ({
			context: { user, session, headers, responseHeaders, requestId, defer, mediaTiming },
			input,
		}) => {
			responseHeaders?.set("Cache-Control", "private, no-store");
			try {
				const result = await submitGenerationForUser(
					user.id,
					input,
					undefined,
					mediaTiming ?? createFlowTiming({ requestId }),
					defer,
				);
				if (result.replayed) return result;
				// Only the new admission owns the observation, even across browser sessions.
				const confirmation = persistGenerationJourneyConfirmation(
					{
						headers,
						stage: "job_admitted",
						entityKey: result.job.id,
						refs: input.journey,
						user: { ...user, isAnonymous: false },
						impersonated: Boolean(session.impersonatedBy),
					},
					{ save: recordGrowthEvent },
				);
				await deferOrWait(confirmation, defer);
				return result;
			} catch (error) {
				if (error instanceof PromptConfirmationRequired)
					return { confirmation: { jobId: error.jobId } };
				throw toMediaOrpcError(error);
			}
		},
	);
