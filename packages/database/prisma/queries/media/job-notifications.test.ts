import { afterEach, describe, expect, it, vi } from "vitest";

import {
	acknowledgePublishedMediaJobNotification,
	mediaJobNotification,
	ownsMediaJobSubscription,
	recordMediaJobNotification,
} from "./job-notifications";
import type { MediaDatabaseClient } from "./types";

afterEach(() => vi.unstubAllEnvs());

describe("committed result notification intents", () => {
	it("uses a stable event identity and inserts only into the supplied transaction", async () => {
		vi.stubEnv("MEDIA_JOB_EVENTS_ENABLED", "true");
		const $executeRaw = vi.fn().mockResolvedValue(1);
		const tx = { $executeRaw } as unknown as MediaDatabaseClient;
		const input = { jobId: "job-a", revision: "asset:a:g1:ready" };
		const first = await recordMediaJobNotification(tx, input);
		expect(await recordMediaJobNotification(tx, input)).toEqual(first);
		expect(first).not.toEqual(mediaJobNotification({ ...input, revision: "asset:a:g2:ready" }));
		expect($executeRaw).toHaveBeenCalledTimes(2);
		for (const [statement, ...args] of $executeRaw.mock.calls) {
			expect(statement.join("?")).toContain("'MEDIA_JOB_UPDATED','GenerationJob'");
			expect(statement.join("?")).toContain('ON CONFLICT ("dedupeKey") DO NOTHING');
			expect(args).toEqual([
				first.eventId,
				"job-a",
				"media-job-updated:" + first.eventId.slice(4),
				JSON.stringify(first),
			]);
		}
	});
	it("does not emit a new event until receiver-first rollout enables producers", async () => {
		vi.stubEnv("MEDIA_JOB_EVENTS_ENABLED", "false");
		const $executeRaw = vi.fn();
		await recordMediaJobNotification({ $executeRaw } as unknown as MediaDatabaseClient, {
			jobId: "job",
			revision: "ready",
		});
		expect($executeRaw).not.toHaveBeenCalled();
	});
	it("checks the current user owner using only the job identity projection", async () => {
		const $queryRaw = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([{ owned: true }]);
		expect(await ownsMediaJobSubscription("owner", "job", { $queryRaw })).toBe(false);
		expect(await ownsMediaJobSubscription("owner", "job", { $queryRaw })).toBe(true);
		for (const [query, ...values] of $queryRaw.mock.calls) {
			expect(query.join("?")).toContain('WHERE id=? AND "ownerType"=\'USER\' AND "ownerId"=?');
			expect(values).toEqual(["job", "owner"]);
		}
	});
	it("never steals an Outbox lease when acknowledging the fast delivery", async () => {
		const $executeRaw = vi.fn().mockResolvedValue(0);
		const event = mediaJobNotification({ jobId: "job", revision: "ready" });
		await acknowledgePublishedMediaJobNotification(event, {
			$executeRaw,
		} as unknown as MediaDatabaseClient);
		expect($executeRaw).toHaveBeenCalledOnce();
		const [query, ...args] = $executeRaw.mock.calls[0]!;
		expect(query.join("?")).toContain("SET status='PROCESSED'");
		expect(query.join("?")).toContain(`WHERE id=? AND "eventType"='MEDIA_JOB_UPDATED'`);
		expect(query.join("?")).toContain(
			`"aggregateId"=? AND status='PENDING' AND "leaseToken" IS NULL`,
		);
		expect(args).toEqual([event.eventId, "job"]);
	});
});
