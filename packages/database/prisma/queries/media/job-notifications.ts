import { createHash } from "node:crypto";

import { GUEST_TRIAL_PRODUCT_KEYS } from "@repo/config/guest-trial";

import {
	getRequestSqlDatabase,
	getSnapshotReader,
	type SnapshotReader,
	type SqlExecutor,
} from "../../client";
import type { MediaDatabaseClient } from "./types";

export interface MediaJobNotification {
	eventId: string;
	jobId: string;
	/** Opaque committed revision; a READY asset can precede the job version. */
	version: string;
}

export function mediaJobNotification(input: {
	jobId: string;
	revision: string;
}): MediaJobNotification {
	if (!input.jobId || input.jobId.length > 128 || !input.revision || input.revision.length > 256)
		throw new Error("INVALID_MEDIA_JOB_NOTIFICATION");
	const digest = createHash("sha256")
		.update(JSON.stringify([input.jobId, input.revision]))
		.digest("hex");
	return { eventId: `mju_${digest}`, jobId: input.jobId, version: input.revision };
}

/** Call inside the transaction which makes the result visible. */
export async function recordMediaJobNotification(
	tx: SqlExecutor,
	input: { jobId: string; revision: string },
): Promise<MediaJobNotification> {
	const notification = mediaJobNotification(input);
	if (process.env.MEDIA_JOB_EVENTS_ENABLED !== "true") return notification;
	const digest = notification.eventId.slice(4);
	// The ID is already known; a duplicate-safe insert avoids an upsert existence read.
	await tx.$executeRaw`
		INSERT INTO outbox_event(id,"eventType","aggregateType","aggregateId","dedupeKey",payload)
		VALUES(${notification.eventId},'MEDIA_JOB_UPDATED','GenerationJob',${input.jobId},${"media-job-updated:" + digest},${JSON.stringify(notification)}::jsonb)
		ON CONFLICT ("dedupeKey") DO NOTHING`;
	return notification;
}

export async function ownsMediaJobSubscription(
	userId: string,
	jobId: string,
	reader: SnapshotReader = getSnapshotReader(),
): Promise<boolean> {
	const [owned] = await reader.$queryRaw<Array<{ owned: boolean }>>`
        SELECT true AS owned FROM generation_job
        WHERE id=${jobId} AND "ownerType"='USER' AND "ownerId"=${userId}`;
	return owned?.owned === true;
}

/** Notification only. The anonymous session may follow its own current trial,
 * never a registered account, another trial, or a previous compensated job. */
export async function guestJobSubscriptionExpiry(
	ownerId: string,
	jobId: string,
	reader: SnapshotReader = getSnapshotReader(),
) {
	const [row] = await reader.$queryRaw<{ expiresAt: Date }[]>`
		SELECT trial."expiresAt" FROM generation_job job
		JOIN guest_media_trial trial ON trial.id=job."guestTrialId" AND trial."ownerId"=job."ownerId"
		WHERE job.id=${jobId} AND job."ownerType"='USER' AND job."ownerId"=${ownerId}
			AND job."executionEngine"='legacy' AND job."serviceClass"='GUEST_SLOW'
			AND job."productKey"=ANY(${[...GUEST_TRIAL_PRODUCT_KEYS]}::text[])
			AND (trial."currentJobId"=job.id OR trial."consumedJobId"=job.id)
			AND trial."expiresAt">clock_timestamp()`;
	return row?.expiresAt.getTime() ?? null;
}

/** The fast publisher must never steal a consumer's lease or ACK before hub persistence. */
export async function acknowledgePublishedMediaJobNotification(
	notification: MediaJobNotification,
	client?: MediaDatabaseClient,
): Promise<void> {
	const db = client ? getRequestSqlDatabase(client) : getRequestSqlDatabase();
	await db.$executeRaw`
		UPDATE outbox_event SET status='PROCESSED',"processedAt"=clock_timestamp(),"lastError"=NULL
		WHERE id=${notification.eventId} AND "eventType"='MEDIA_JOB_UPDATED'
			AND "aggregateId"=${notification.jobId} AND status='PENDING' AND "leaseToken" IS NULL`;
}
