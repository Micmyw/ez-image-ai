import { temporaryReferenceObjectKey, type TemporaryReference } from "@repo/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Prisma } from "#prisma-runtime-client";

import {
	adoptTemporaryReference,
	commitTemporaryReferenceVerificationTransaction,
	reserveTemporaryReference,
	unexpiredStorageReservations,
} from "./temporary-references";

const now = new Date("2026-10-22T04:00:00Z");
const reference: TemporaryReference = {
	v: 1,
	ownerId: "temporary-owner",
	assetId: "83c3d232-19aa-4be3-9eed-c88a73456789",
	contentType: "image/png",
	bytes: 100,
	checksum: "a".repeat(64),
	createdAt: now.toISOString(),
	expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
};
const verification = {
	provider: "seeapi",
	ruleVersion: "rule-current",
	policyVersion: "policy-current",
};

function store() {
	const state = {
		reservation: {
			id: "reservation",
			ownerType: "USER",
			ownerId: reference.ownerId,
			status: "ACTIVE",
			bytes: BigInt(reference.bytes),
			referenceKey: `temporary-reference:${reference.assetId}`,
			expiresAt: new Date(reference.expiresAt),
		},
		asset: null as Record<string, unknown> | null,
		events: [] as Array<Record<string, unknown>>,
		blocked: false,
		clock: now,
	};
	const saveEvent = vi.fn(async (assetId: unknown) => {
		state.events.push({
			id: "verification-event",
			eventType: "MEDIA_ASSET_VERIFY",
			aggregateId: assetId,
		});
		return [{ id: "verification-event" }];
	});
	const commitActive = vi.fn(() => true);
	const insertAsset = (params: unknown[]) => {
		const [
			id,
			ownerId,
			objectKey,
			mimeType,
			byteSize,
			checksum,
			deleteAfter,
			verificationProvider,
			verificationRuleVersion,
			verificationPolicyVersion,
		] = params.slice(-10);
		state.asset = {
			id,
			ownerId,
			objectKey,
			mimeType,
			byteSize,
			checksum,
			finalizedAt: state.clock,
			deleteAfter,
			verificationProvider,
			verificationRuleVersion,
			verificationPolicyVersion,
			verificationDeadlineAt: new Date(state.clock.getTime() + 120_000),
			kind: "INPUT",
			status: "VERIFYING",
			ownerType: "USER",
			verificationGeneration: 1,
			verificationEngine: "legacy",
			verificationAttemptCount: 0,
			verificationProviderTaskId: null,
			verificationSubmissionToken: null,
			verificationSubmissionUncertain: false,
			deletedAt: null,
		};
		return saveEvent(id);
	};
	const tx = {
		$executeRaw: vi.fn(async (_sql: TemplateStringsArray, ..._values: unknown[]) => 1),
		$queryRaw: vi.fn(async (sql: TemplateStringsArray, ...values: unknown[]) => {
			const { sql: command, values: params } = Prisma.sql(sql, ...values);
			if (command.includes("FROM admission LEFT JOIN reserved"))
				return state.clock >= state.reservation.expiresAt
					? [{ denial: "TEMPORARY_REFERENCE_EXPIRED" }]
					: [{ id: "reservation", bytes: state.reservation.bytes, denial: null }];
			if (command.includes("WITH matched AS MATERIALIZED")) {
				const row = state.reservation;
				const [id, ownerId, key, bytes, expiresAt] = params;
				if (
					row.id !== id ||
					row.ownerType !== "USER" ||
					ownerId !== row.ownerId ||
					row.bytes !== bytes ||
					row.referenceKey !== key ||
					row.expiresAt.getTime() !== (expiresAt as Date).getTime()
				)
					return [];
				const fresh = row.status === "ACTIVE";
				if (fresh && commitActive()) row.status = "COMMITTED";
				if (row.status !== "COMMITTED") return [];
				const event =
					fresh &&
					!state.blocked &&
					state.clock < row.expiresAt &&
					command.includes("INSERT INTO media_asset")
						? (await insertAsset(params))[0]
						: null;
				return [{ fresh, now: state.clock, disabled: state.blocked, eventId: event?.id }];
			}
			if (command.includes("FROM media_asset WHERE id=")) {
				const [id, key, owner, bytes, expiresAt] = params;
				const r = state.reservation;
				if (
					r.status !== "COMMITTED" ||
					owner !== r.ownerId ||
					r.ownerType !== "USER" ||
					r.referenceKey !== key ||
					r.bytes !== bytes ||
					r.expiresAt.getTime() !== (expiresAt as Date).getTime()
				)
					return [];
				return [state.asset?.id === id ? state.asset : { id: null }];
			}
			if (command.includes("INSERT INTO media_asset")) return insertAsset(params);
			return [{ now: state.clock, pending: 0, reserved: 0n }];
		}),
		storageUsageReservation: { findUnique: vi.fn(async () => state.reservation) },
	};
	const queries = (part: string) =>
		[...tx.$executeRaw.mock.calls, ...tx.$queryRaw.mock.calls]
			.map(([sql, ...args]) => Prisma.sql(sql, ...args).sql)
			.filter((command) => command.includes(part));
	const client = {
		$transaction: vi.fn(
			async (
				operation: (value: typeof tx) => Promise<unknown>,
				_options?: Record<string, unknown>,
			) => {
				const before = structuredClone(state);
				try {
					return await operation(tx);
				} catch (error) {
					Object.assign(state, before);
					throw error;
				}
			},
		),
	};
	const commit = (profile: typeof verification | null = verification) =>
		commitTemporaryReferenceVerificationTransaction(
			{
				ownerId: reference.ownerId,
				reservationId: "reservation",
				reference,
				verification: profile,
			},
			client as never,
		);
	const adopt = () =>
		adoptTemporaryReference(
			{
				value: reference,
				fenceInitialReview: false,
				ownerId: reference.ownerId,
				assetIds: [reference.assetId],
				now: state.clock,
				verification,
			},
			tx as never,
		);
	const reserve = () =>
		reserveTemporaryReference(
			{
				ownerId: reference.ownerId,
				assetId: reference.assetId,
				bytes: reference.bytes,
				expiresAt: new Date(reference.expiresAt),
				maximumBytes: 100n,
			},
			client as never,
		);
	return { state, tx, client, commit, adopt, reserve, saveEvent, commitActive, queries };
}

afterEach(() => vi.unstubAllEnvs());

describe("retained temporary reference quota", () => {
	it("retains committed and unknown-upload temporary bytes after access expiry while deletion is paused", () => {
		vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", undefined);
		expect(unexpiredStorageReservations(now).OR).toContainEqual({
			status: { in: ["ACTIVE", "COMMITTED"] },
		});
	});
	it("keeps the prior temporary quota policy after explicit deletion enablement", () => {
		vi.stubEnv("MEDIA_IMAGE_AUTO_DELETE_ENABLED", "true");
		expect(unexpiredStorageReservations(now).OR).not.toContainEqual({
			status: { in: ["ACTIVE", "COMMITTED"] },
		});
	});
});

describe.each(["false", "true"])(
	"temporary reference pre-review preparation (fresh read=%s)",
	(enabled) => {
		beforeEach(() => vi.stubEnv("MEDIA_STORAGE_FRESH_READ_ENABLED", enabled));
		it("atomically commits immutable upload, VERIFYING asset and one durable event before Generate", async () => {
			const f = store();
			expect(await f.commit()).toEqual({ reference, continuationEventIds: ["verification-event"] });
			expect(f.state.reservation.status).toBe("COMMITTED");
			expect(f.tx.storageUsageReservation.findUnique).not.toHaveBeenCalled();
			expect(f.queries("FROM media_asset")).toHaveLength(0);
			expect(f.state.asset).toMatchObject({
				id: reference.assetId,
				ownerId: reference.ownerId,
				kind: "INPUT",
				status: "VERIFYING",
				objectKey: temporaryReferenceObjectKey(reference),
				checksum: reference.checksum,
				verificationGeneration: 1,
				verificationProvider: verification.provider,
				verificationRuleVersion: verification.ruleVersion,
				verificationPolicyVersion: verification.policyVersion,
				deleteAfter: new Date(reference.expiresAt),
			});
			expect(f.state.events).toMatchObject([
				{ eventType: "MEDIA_ASSET_VERIFY", aggregateId: reference.assetId },
			]);
			expect(f.queries("UPDATE storage_usage_reservation")).toHaveLength(1);
			expect(f.queries("INSERT INTO media_asset")[0]).toContain("INSERT INTO outbox_event");
			expect(f.queries("FOR UPDATE")).toHaveLength(enabled === "true" ? 1 : 0);
			expect(f.tx.$executeRaw).toHaveBeenCalledOnce();
			expect(f.tx.$queryRaw).toHaveBeenCalledOnce();
		});

		it("rolls back the quota commit and asset if durable event creation fails", async () => {
			const f = store();
			f.saveEvent.mockRejectedValueOnce(new Error("commit failed"));
			await expect(f.commit()).rejects.toThrow("commit failed");
			expect(f.state.reservation.status).toBe("ACTIVE");
			expect(f.state.asset).toBeNull();
		});

		it("duplicate commit and Generate reuse the pending generation without another event or reset", async () => {
			const f = store();
			await f.commit();
			Object.assign(f.state.asset!, {
				verificationProviderTaskId: "pending-task",
				verificationAttemptCount: 1,
			});
			const before = structuredClone(f.state.asset);
			expect(await f.commit()).toEqual({ reference, continuationEventIds: [] });
			expect(await f.adopt()).toMatchObject({ reference, asset: before });
			expect(f.state.asset).toEqual(before);
			expect(f.state.events).toHaveLength(1);
			expect(f.saveEvent).toHaveBeenCalledOnce();
		});

		it.each(["environment", "runtime"])(
			"keeps pure uploads when generation is disabled by %s",
			async (source) => {
				const f = store();
				f.state.blocked = source === "runtime";
				expect(await f.commit(source === "environment" ? null : verification)).toEqual({
					reference,
					continuationEventIds: [],
				});
				expect(f.state.reservation.status).toBe("COMMITTED");
				expect(f.state.asset).toBeNull();
				expect(f.state.events).toEqual([]);
			},
		);

		it.each([
			{ ownerId: "other" },
			{ ownerType: "ORGANIZATION" },
			{ bytes: 99n },
			{ referenceKey: "temporary-reference:other" },
			{ status: "RELEASED" },
			{ expiresAt: new Date(now.getTime() + 5000) },
		])("rejects a mismatched reservation before preparation: %s", async (change) => {
			const f = store();
			Object.assign(f.state.reservation, change);
			await expect(f.commit()).rejects.toThrow("TEMPORARY_REFERENCE_INVALID");
			expect(f.state.asset).toBeNull();
		});

		it("checks the database clock after admission locks and retains expiry for abandoned uploads", async () => {
			const f = store();
			await f.commit();
			expect(f.state.asset?.deleteAfter).toEqual(new Date(reference.expiresAt));
			expect(f.state.asset?.objectKey).toMatch(/^users\/temporary-references\/v1\//);
			f.state.clock = new Date(reference.expiresAt);
			await expect(f.commit()).rejects.toThrow("TEMPORARY_REFERENCE_EXPIRED");
			await expect(f.adopt()).rejects.toThrow("TEMPORARY_REFERENCE_EXPIRED");
			expect(unexpiredStorageReservations(f.state.clock).OR).toContainEqual({
				expiresAt: { gt: f.state.clock },
			});
		});

		it.each([
			{ ownerId: "other" },
			{ objectKey: "users/other/object" },
			{ checksum: "b".repeat(64) },
			{ byteSize: 99n },
			{ mimeType: "image/jpeg" },
			{ verificationGeneration: 0 },
			{ verificationEngine: "video-workflow-v1" },
			{ deleteAfter: new Date(now.getTime() + 1000) },
			{ deletedAt: now },
			{ status: "QUARANTINED" },
		])("cannot adopt mismatched immutable objects or terminal verification: %s", async (change) => {
			const f = store();
			await f.commit();
			Object.assign(f.state.asset!, change);
			await expect(f.adopt()).rejects.toThrow("ASSET_NOT_READY");
			await expect(f.commit()).rejects.toThrow("ASSET_NOT_READY");
			expect(f.saveEvent).toHaveBeenCalledOnce();
		});

		it.each([
			{ verificationProvider: "other" },
			{ verificationRuleVersion: "old-rule" },
			{ verificationPolicyVersion: "old-policy" },
		])(
			"refuses stale policy while preserving the same pending provider task: %s",
			async (change) => {
				const f = store();
				await f.commit();
				Object.assign(f.state.asset!, { verificationProviderTaskId: "pending-task", ...change });
				await expect(f.adopt()).rejects.toThrow("ASSET_MODERATION_EVIDENCE_STALE");
				await expect(f.commit()).rejects.toThrow("ASSET_MODERATION_EVIDENCE_STALE");
				expect(f.state.asset?.verificationProviderTaskId).toBe("pending-task");
				expect(f.saveEvent).toHaveBeenCalledOnce();
			},
		);

		it.each([
			{},
			{ verificationAttemptCount: 1 },
			{ verificationProviderTaskId: "accepted-task" },
			{ verificationSubmissionToken: "uncertain-submission" },
			{ verificationSubmissionUncertain: true },
			{ verificationLeaseToken: "active-lease" },
			{ verificationProvider: "retired-provider" },
		])(
			"rejects missing review policy even before the first provider attempt: %s",
			async (started) => {
				const f = store();
				await f.commit();
				Object.assign(f.state.asset!, {
					verificationProvider: null,
					verificationRuleVersion: null,
					verificationPolicyVersion: null,
					...started,
				});
				const before = structuredClone(f.state.asset);
				await expect(f.adopt()).rejects.toThrow("ASSET_MODERATION_EVIDENCE_STALE");
				await expect(f.commit()).rejects.toThrow("ASSET_MODERATION_EVIDENCE_STALE");
				expect(f.state.asset).toEqual(before);
				expect(f.saveEvent).toHaveBeenCalledOnce();
			},
		);
	},
);

describe("temporary reference isolation and rollback boundaries", () => {
	it.each([undefined, "false", "TRUE", "1", "true"])(
		"uses fresh reads only for exact opt-in %s",
		async (enabled) => {
			vi.stubEnv("MEDIA_STORAGE_FRESH_READ_ENABLED", enabled);
			const f = store();
			await f.reserve();
			await f.commit();
			expect(f.client.$transaction).toHaveBeenCalledTimes(2);
			for (const call of f.client.$transaction.mock.calls) {
				expect(call[1]).toMatchObject({
					isolationLevel: enabled === "true" ? "ReadCommitted" : "Serializable",
					maxWait: 5000,
					timeout: 20_000,
				});
			}
		},
	);

	it.each(["false", "true"])(
		"does not replay an unknown commit under fresh read=%s",
		async (enabled) => {
			vi.stubEnv("MEDIA_STORAGE_FRESH_READ_ENABLED", enabled);
			const f = store();
			const unknown = new Error("connection closed after COMMIT");
			f.client.$transaction.mockRejectedValueOnce(unknown);
			await expect(f.commit()).rejects.toBe(unknown);
			expect(f.client.$transaction).toHaveBeenCalledOnce();
		},
	);

	it.each(["false", "true"])(
		"preserves finite legacy rollback retries only for fresh read=%s",
		async (enabled) => {
			vi.stubEnv("MEDIA_STORAGE_FRESH_READ_ENABLED", enabled);
			const f = store();
			const conflict = Object.assign(new Error("confirmed transaction rollback"), {
				code: "P2034",
			});
			f.client.$transaction.mockRejectedValueOnce(conflict);
			if (enabled === "true") {
				await expect(f.commit()).rejects.toBe(conflict);
				expect(f.client.$transaction).toHaveBeenCalledOnce();
			} else {
				await expect(f.commit()).resolves.toMatchObject({
					continuationEventIds: ["verification-event"],
				});
				expect(f.client.$transaction).toHaveBeenCalledTimes(2);
			}
		},
	);

	it("uses the post-lock database time to reject an expired reservation before quota writes", async () => {
		vi.stubEnv("MEDIA_STORAGE_FRESH_READ_ENABLED", "true");
		const f = store();
		f.state.clock = new Date(reference.expiresAt);
		await expect(f.reserve()).rejects.toThrow("TEMPORARY_REFERENCE_EXPIRED");
		expect(f.queries("FROM admission LEFT JOIN reserved")).toHaveLength(1);
		expect(f.tx.storageUsageReservation.findUnique).not.toHaveBeenCalled();
	});

	it("stops before committing when the reservation row cannot be locked", async () => {
		vi.stubEnv("MEDIA_STORAGE_FRESH_READ_ENABLED", "true");
		const f = store();
		f.tx.$executeRaw.mockResolvedValueOnce(0);
		await expect(f.commit()).rejects.toThrow("TEMPORARY_REFERENCE_INVALID");
		expect(f.tx.$queryRaw).not.toHaveBeenCalled();
		expect(f.state.reservation.status).toBe("ACTIVE");
	});

	it("rolls back preparation when a competing ACTIVE reservation transition wins", async () => {
		vi.stubEnv("MEDIA_STORAGE_FRESH_READ_ENABLED", "true");
		const f = store();
		f.commitActive.mockReturnValueOnce(false);
		await expect(f.commit()).rejects.toThrow("TEMPORARY_REFERENCE_INVALID");
		expect(f.state.reservation.status).toBe("ACTIVE");
		expect(f.state.asset).toBeNull();
		expect(f.saveEvent).not.toHaveBeenCalled();
	});
});
