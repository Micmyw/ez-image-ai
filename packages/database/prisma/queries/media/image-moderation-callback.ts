import { Prisma } from "#prisma-runtime-client";

import type { SqlDatabase, SqlExecutor } from "../../request-sql";
import {
	createCallbackDatabaseTiming,
	type CallbackDatabaseTimingOptions,
} from "./callback-timing";
import {
	readyImagePhase,
	type CallbackOwnerRow,
	type ImagePhaseWakeResult,
} from "./image-phase-ownership";

/** Persist one completion signal per submission identity. It never supplies a verdict. */
export async function wakeImageModeration(
	input: { assetId: string; generation: number; submissionToken: string },
	client: SqlDatabase,
	options: CallbackDatabaseTimingOptions = {},
): Promise<ImagePhaseWakeResult> {
	const timing = createCallbackDatabaseTiming(options);
	const identity = Prisma.sql`id = ${input.assetId} AND "verificationEngine" = 'legacy'
		AND "verificationProvider" = 'seeapi' AND "mimeType" LIKE 'image/%'
		AND "verificationGeneration" = ${input.generation}
		AND "verificationSubmissionToken" = ${input.submissionToken}`;
	// Polling often finishes first. A final decision for this exact submission
	// needs no wake. A miss says nothing until we hold the lock.
	const [finished] = await timing.measure(
		"read",
		() => client.$queryRaw<{ done: boolean }[]>`
		SELECT true AS done FROM media_asset WHERE ${identity}
			AND status IN ('READY', 'QUARANTINED')
			AND NULLIF("verificationProviderTaskId", '') IS NOT NULL AND NOT "verificationSubmissionUncertain"
			AND "verificationLeaseToken" IS NULL AND "verificationLeasedUntil" IS NULL
			AND "verificationNextAttemptAt" IS NULL`,
	);
	if (finished?.done) return { status: "terminal" };
	return timing.transaction<ImagePhaseWakeResult, SqlExecutor>(
		(body) => client.$transaction(body),
		async (tx) => {
			// Take the advisory lock in its own statement so the next snapshot sees
			// a submission, query or phase change that committed while we waited.
			await timing.measure(
				"lock",
				() =>
					tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`media-verification:${input.assetId}`}, 0))`,
			);
			const [wake] = await timing.measure(
				"persist",
				() => tx.$queryRaw<
					Array<
						CallbackOwnerRow & {
							live: boolean;
							ready: boolean;
							persisted: boolean;
						}
					>
				>`
				WITH locked AS MATERIALIZED (
					SELECT id, status, "deletedAt", "deleteAfter", "verificationGeneration",
						"verificationProviderTaskId", "verificationSubmissionUncertain",
						"verificationLeasedUntil", "verificationNextAttemptAt", "verificationCallbackReceivedAt"
					FROM media_asset
					WHERE ${identity}
					FOR UPDATE
				), observed AS MATERIALIZED (
					SELECT *, clock_timestamp()::timestamptz(3) AS now FROM locked
				), state AS MATERIALIZED (
					SELECT id, now, "verificationGeneration",
						status = 'VERIFYING' AND "deletedAt" IS NULL
							AND ("deleteAfter" IS NULL OR "deleteAfter" > now) AS live,
						"verificationCallbackReceivedAt" IS NULL AS fresh,
						"verificationNextAttemptAt" IS NULL OR "verificationNextAttemptAt" <= now AS due,
						NULLIF("verificationProviderTaskId", '') IS NOT NULL
							AND NOT "verificationSubmissionUncertain"
							AND ("verificationLeasedUntil" IS NULL OR "verificationLeasedUntil" <= now) AS queryable
					FROM observed
				), marked AS (
					UPDATE media_asset a SET "verificationCallbackReceivedAt" = s.now, "updatedAt" = s.now,
						"verificationNextAttemptAt" = CASE WHEN s.queryable THEN s.now ELSE a."verificationNextAttemptAt" END
					FROM state s WHERE a.id = s.id AND s.live AND s.fresh RETURNING a.id
				)
				SELECT s.live, NOT s.fresh OR EXISTS (SELECT 1 FROM marked) AS persisted,
					s.queryable AND (s.fresh OR s.due) AS ready, owner."phaseKey", owner."workflowId", owner.epoch
				FROM state s LEFT JOIN media_workflow_phase_owner owner
					ON owner."phaseKind" = 'verification' AND owner."subjectId" = s.id
					AND owner.generation = s."verificationGeneration" AND owner."leasedUntil" > s.now`,
			);
			if (!wake) return { status: "invalid" };
			if (!wake.live) return { status: "terminal" };
			if (!wake.persisted) throw new Error("IMAGE_CALLBACK_PERSISTENCE_FAILED");
			// A duplicate may retry a lost wake, never accelerate consumed backoff.
			return wake.ready ? readyImagePhase(wake) : { status: "recorded" };
		},
	);
}

/** Call under the verification lock after validating the current lease and generation. */
export function imageModerationRetryAt(input: {
	retryAt: Date | null;
	now: Date;
	callbackReceivedAt: Date | null;
	claimedCallbackReceivedAt: Date | null | undefined;
	providerTaskId: string | null;
	submissionUncertain: boolean;
	pending: boolean;
}): Date | null {
	if (
		input.pending &&
		input.retryAt &&
		input.providerTaskId &&
		!input.submissionUncertain &&
		input.callbackReceivedAt &&
		(!input.claimedCallbackReceivedAt || input.callbackReceivedAt > input.claimedCallbackReceivedAt)
	) {
		return input.retryAt < input.now ? input.retryAt : input.now;
	}
	return input.retryAt;
}
