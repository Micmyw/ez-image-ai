import { describe, expect, it, vi } from "vitest";

import { expireMediaUploads } from "./expire-media-uploads";

describe("expireMediaUploads", () => {
	it("runs draft and upload-session expiration from one bounded maintenance job", async () => {
		const now = new Date("2026-08-14T00:00:00Z");
		const expireDrafts = vi.fn(async () => ({ expiredDrafts: 2, cleanupDue: false }));
		const expireUploadSessions = vi.fn(async () => 3);
		await expect(
			expireMediaUploads(
				{ now, limit: 1000 },
				{ expireDrafts, expireUploadSessions, purgeAnalytics: vi.fn() },
			),
		).resolves.toEqual({ expiredDrafts: 2, expiredUploadSessions: 3, cleanupIdle: false });
		expect(expireDrafts).toHaveBeenCalledWith(now);
		expect(expireUploadSessions).toHaveBeenCalledWith(now, 500);
	});
	it("flushes a new draft cleanup even when no upload session expired", async () => {
		await expect(
			expireMediaUploads(
				{},
				{
					expireDrafts: async () => ({ expiredDrafts: 1, cleanupDue: true }),
					expireUploadSessions: async () => 0,
					purgeAnalytics: vi.fn(),
				},
			),
		).resolves.toEqual({ expiredDrafts: 1, expiredUploadSessions: 0, cleanupIdle: false });
	});
});
