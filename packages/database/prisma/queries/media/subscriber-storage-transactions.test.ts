import { describe, expect, it, vi } from "vitest";

import { Prisma } from "#prisma-runtime-client";

// The PostgreSQL suite checks actual usage, subscription expiry, concurrency,
// and the absence of all writes after a denial. Check the request boundaries here.
vi.mock("../../client", () => ({
	getRequestSqlDatabase: (client: unknown) => client,
	getDatabaseClient: () => {
		throw new Error("explicit client required");
	},
}));

import { createMediaUploadSessionTransaction } from "./assets";
import { reserveGenerationOutputStorageTransaction } from "./output-transfer";
import { reserveTemporaryReference } from "./temporary-references";

const upload = {
	assetId: "asset-a",
	sessionId: "session-a",
	ownerType: "USER" as const,
	ownerId: "owner-a",
	kind: "INPUT" as const,
	objectKey: "users/owner-a/final.png",
	stagingObjectKey: "users/owner-a/staging.png",
	mimeType: "image/png",
	expectedBytes: 60n,
	tokenHash: "hash-a",
	expiresAt: new Date(Date.now() + 60_000),
	multipartUploadId: null,
	limits: { maximumActiveSessions: 5, maximumReservedBytes: 100n },
};

describe("subscriber storage transaction boundaries", () => {
	it("makes all session writes depend on a metered reservation after taking the owner lock", async () => {
		const f = fixture();
		await createMediaUploadSessionTransaction(upload, f.client as never);
		const { text, values } = f.statements[0]!;
		expect(f.statements).toHaveLength(1);
		expect(values).toEqual(
			expect.arrayContaining([
				upload.ownerId,
				upload.expectedBytes,
				"media-upload:session-a",
				upload.limits.maximumReservedBytes,
			]),
		);
		expect(text).toContain("FROM admission WHERE denial IS NULL");
		expect(text.match(/FROM reserved/g)).toHaveLength(3);
		expect(text.indexOf("usage.used")).toBeLessThan(text.indexOf("FROM subscription"));
		expect(text).toContain("s.status='PENDING'");
	});
	it("never creates an upload without a confirmed receipt", async () => {
		const f = fixture();
		f.tx.$queryRaw = async () => [];
		await expect(createMediaUploadSessionTransaction(upload, f.client as never)).rejects.toThrow(
			"UPLOAD_SESSION_NOT_CREATED",
		);
	});
	it("still refuses zero-byte uploads and non-USER owners", async () => {
		const f = fixture();
		await expect(
			createMediaUploadSessionTransaction({ ...upload, expectedBytes: 0n }, f.client as never),
		).rejects.toThrow("Expected upload bytes must be positive");
		await expect(
			createMediaUploadSessionTransaction(
				{ ...upload, ownerType: "ORGANIZATION" } as never,
				f.client as never,
			),
		).rejects.toThrow("USER owners only");
	});
	it("binds the temporary reservation to its exact owner, bytes, expiry and reference", async () => {
		const f = fixture();
		const value = {
			ownerId: upload.ownerId,
			assetId: "asset-a",
			bytes: 60,
			expiresAt: upload.expiresAt,
			maximumBytes: 100n,
		};
		await expect(reserveTemporaryReference(value, f.client as never)).resolves.toEqual({
			id: "reservation",
			bytes: 60n,
		});
		const { text, values } = f.statements[0]!;
		expect(f.statements).toHaveLength(1);
		expect(values).toEqual(
			expect.arrayContaining([
				upload.ownerId,
				60n,
				"temporary-reference:asset-a",
				upload.expiresAt,
				100n,
			]),
		);
		expect(text).toContain("TEMPORARY_REFERENCE_EXPIRED");
		expect(text).toContain("INTERVAL '15 minutes'");
		expect(text).not.toContain("media_upload_session");
		await expect(
			reserveTemporaryReference({ ...value, maximumBytes: 0n }, f.client as never),
		).rejects.toThrow("MEDIA_STORAGE_QUOTA_INVALID");
	});
	it.each(["ACTIVE_UPLOAD_SESSION_LIMIT_EXCEEDED", "STORAGE_QUOTA_EXCEEDED"])(
		"propagates %s without a second write",
		async (denial) => {
			const f = fixture();
			const check = vi.fn().mockResolvedValue([{ denial }]);
			f.tx.$queryRaw = check;
			await expect(createMediaUploadSessionTransaction(upload, f.client as never)).rejects.toThrow(
				denial,
			);
			await expect(
				reserveTemporaryReference(
					{
						ownerId: upload.ownerId,
						assetId: "ref",
						bytes: 60,
						expiresAt: upload.expiresAt,
						maximumBytes: 100n,
					},
					f.client as never,
				),
			).rejects.toThrow(denial);
			expect(check).toHaveBeenCalledTimes(2);
		},
	);
	it("finishes metered output admitted while subscribed after subscription expiry", async () => {
		const f = fixture();
		await expect(
			reserveGenerationOutputStorageTransaction(
				{
					assetId: "asset-a",
					ownerId: "owner-a",
					transferToken: "transfer",
					bytes: 60n,
					maximumStorageBytes: 100n,
				},
				f.client as never,
			),
		).resolves.toMatchObject({ outcome: "RESERVED", bytes: 60n });
		expect(f.reservations).toEqual([
			expect.objectContaining({ ownerId: "owner-a", bytes: 60n, status: "ACTIVE" }),
		]);
	});
});

function fixture() {
	const reservations: Record<string, unknown>[] = [];
	const statements: Prisma.Sql[] = [];
	const tx = {
		$executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
			if (sql.join("?").trimStart().startsWith("INSERT INTO storage_usage_reservation")) {
				const [ownerType, ownerId, bytes, referenceKey] = values;
				reservations.push({ ownerType, ownerId, bytes, referenceKey, status: "ACTIVE" });
			}
			return 1;
		},
		$queryRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
			if (sql.join("?").includes("WITH locked_transfer"))
				return [
					{
						...(await tx.mediaAsset.findFirst()),
						kind: "OUTPUT",
						verificationEngine: "legacy",
						observedAt: new Date(),
					},
				];
			if (sql.join("?").includes("FROM admission LEFT JOIN")) {
				statements.push(Prisma.sql(sql, ...values));
				return [
					{
						id: sql.join("?").includes("media_upload_session") ? upload.sessionId : "reservation",
						bytes: 60n,
						denial: null,
					},
				];
			}
			if (sql.join("?").includes("WITH quota AS MATERIALIZED"))
				return [
					{
						status: null,
						reserved: 0n,
						snapshot: { aggregateStoragePolicy: { schemaVersion: 1, maximumBytes: null } },
					},
				];
			throw new Error("unexpected query");
		},
		mediaAsset: {
			create: async ({ data }: { data: Record<string, unknown> }) => data,
			findFirst: async () => ({
				id: "asset-a",
				ownerType: "USER",
				ownerId: "owner-a",
				status: "VERIFYING",
				outputTransferToken: "transfer",
				outputTransferLeaseExpiresAt: new Date(Date.now() + 60_000),
				outputStagingObjectKey: "staging-output",
			}),
		},
	};
	return {
		statements,
		reservations,
		tx,
		client: {
			$transaction: async (operation: (value: typeof tx) => Promise<unknown>) => operation(tx),
		},
	};
}
