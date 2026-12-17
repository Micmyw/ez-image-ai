import type { ScheduledWork } from "@repo/database";
import type { DraftExpiryResult } from "@repo/database/media-editor";

export interface ExpireMediaUploadsDependencies {
	purgeAnalytics(): Promise<unknown>;
	expireDrafts(now: Date): Promise<DraftExpiryResult>;
	expireUploadSessions(now: Date, limit: number): Promise<number>;
}

export async function expireMediaUploads(
	input: {
		limit?: number;
		now?: Date;
		expiry?: Pick<ScheduledWork, "drafts" | "uploads" | "analytics">;
	},
	dependencies: ExpireMediaUploadsDependencies,
) {
	const now = input.now ?? new Date();
	const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
	// A failed sweep cannot cancel another or outlive the request-owned pool.
	const [draft, upload, analytics] = await Promise.allSettled([
		input.expiry?.drafts === false
			? { expiredDrafts: 0, cleanupDue: false }
			: dependencies.expireDrafts(now),
		input.expiry?.uploads === false ? 0 : dependencies.expireUploadSessions(now, limit),
		input.expiry?.analytics === false ? undefined : dependencies.purgeAnalytics(),
	]);
	if (draft.status === "rejected") throw draft.reason;
	if (upload.status === "rejected") throw upload.reason;
	if (analytics.status === "rejected") throw analytics.reason;
	return {
		expiredDrafts: draft.value.expiredDrafts,
		expiredUploadSessions: upload.value,
		cleanupIdle: draft.value.cleanupDue === false && upload.value === 0,
	};
}
