import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./effective-subscription", () => ({ findEffectivePaidSubscription: async () => null }));

vi.mock("../../client", () => ({
	getRequestSqlDatabase: (client: unknown) => client,
	getDatabaseClient: () => {
		throw new Error("explicit client required");
	},
}));

import {
	claimGenerationOutputTransferTransaction,
	type ClaimGenerationOutputTransferInput,
} from "./output-transfer";

const now = new Date("2026-10-22T00:00:00Z");
const input: ClaimGenerationOutputTransferInput = {
	jobId: "job-a",
	ownerId: "owner-a",
	assetId: "asset-a",
	objectKey: "users/owner-a/asset-a.png",
	mimeType: "image/png",
	sourceUrl: "provider-output:job-a:0",
	streamingTransfersOnly: true,
	storageReservation: { bytes: 6n, maximumStorageBytes: 10n },
	createStagingObjectKey: (token) => `users/owner-a/staging/${token}.png`,
	now,
};

function fixture({
	eligible = true,
	asset = {},
}: { eligible?: boolean; asset?: Record<string, unknown> } = {}) {
	const order: string[] = [];
	const tx = {
		$executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
			const sql = strings.join("?");
			if (sql.includes("media_owner_storage_fence")) {
				expect(values[0]).toBe("media-owner-storage-usage:USER:owner-a");
				expect(sql).toMatch(/pg_advisory_xact_lock[\s\S]*INSERT INTO media_owner_storage_fence/);
				order.push("owner-lock", "owner-fence");
			} else if (sql.includes("INSERT INTO storage_usage_reservation")) {
				expect(sql).toContain("'ACTIVE'");
				expect(values).toEqual([
					"USER",
					input.ownerId,
					6n,
					"generation-output:asset-a",
					new Date(now.getTime() + 5 * 60000),
				]);
				order.push("reserve");
			} else {
				expect(sql).toContain("pg_advisory_xact_lock");
				order.push("binding-lock");
			}
			return 1;
		}),
		$queryRaw: vi.fn(async (strings: TemplateStringsArray, ...args: unknown[]) => {
			const sql = strings.join("?");
			if (sql.includes('UPDATE "generation_job"')) {
				expect(sql).toContain("AND \"status\" = 'FINALIZING'");
				order.push("job-fence");
				return eligible ? [{ id: input.jobId, serviceClass: "STANDARD" }] : [];
			}
			if (sql.includes("WITH locked_transfer")) {
				expect(sql).toContain("FOR UPDATE");
				order.push("read");
				return [{ observedAt: now, guestDeleteAfter: null, ...asset }];
			}
			if (sql.includes("WITH claimed AS")) {
				const statement = args[0] as { sql: string; values: unknown[] };
				expect((args[1] as { sql: string }).sql).toContain("INSERT INTO generation_job_asset");
				order.push(
					statement.sql.includes("INSERT INTO media_asset") ? "create+bind" : "reclaim+bind",
				);
				return [{ id: input.assetId }];
			}
			expect(sql).toContain("WITH quota AS MATERIALIZED");
			order.push("usage");
			return [{ status: null, snapshot: null, reserved: 0n }];
		}),
	};
	return {
		tx,
		order,
		client: {
			$transaction: vi.fn(async (operation: (value: typeof tx) => Promise<unknown>) =>
				operation(tx),
			),
		},
	};
}
describe("atomic ordinary output claim and storage reservation", () => {
	afterEach(() => vi.unstubAllEnvs());

	it.each([false, true])(
		"commits the lease and capacity in one transaction without a second asset read (fresh=%s)",
		async (freshRead) => {
			vi.stubEnv("MEDIA_STORAGE_FRESH_READ_ENABLED", String(freshRead));
			const f = fixture();
			const result = await claimGenerationOutputTransferTransaction(input, f.client as never);
			expect(result).toMatchObject({
				outcome: "CLAIMED",
				freshAsset: true,
				reservedStorageBytes: 6n,
			});
			if (result.outcome !== "CLAIMED") throw new Error("claim required");
			expect(f.client.$transaction).toHaveBeenCalledOnce();
			expect(f.client.$transaction).toHaveBeenCalledWith(
				expect.any(Function),
				expect.objectContaining({ isolationLevel: freshRead ? "ReadCommitted" : "Serializable" }),
			);
			expect(f.order).toEqual([
				"owner-lock",
				"owner-fence",
				"job-fence",
				"binding-lock",
				"read",
				"create+bind",
				"usage",
				"reserve",
			]);
			const claim = f.tx.$queryRaw.mock.calls.find(([sql]) =>
				sql.join("?").includes("WITH claimed AS"),
			)!;
			expect((claim[1] as { values: unknown[] }).values).toEqual(
				expect.arrayContaining([result.transferToken, result.stagingObjectKey]),
			);
		},
	);

	it("keeps zero-byte claims free of owner quota work", async () => {
		const f = fixture();
		const result = await claimGenerationOutputTransferTransaction(
			{ ...input, storageReservation: undefined },
			f.client as never,
		);
		expect(result).toMatchObject({ outcome: "CLAIMED" });
		expect(result).not.toHaveProperty("reservedStorageBytes");
		expect(f.order).toEqual(["job-fence", "binding-lock", "read", "create+bind"]);
	});

	it.each([
		{ storageReservation: { bytes: 0n, maximumStorageBytes: 10n } },
		{ storageReservation: { bytes: 6n, maximumStorageBytes: 0n } },
		{ streamingTransfersOnly: false },
	])("rejects invalid combined requests before a transaction: case %#", async (override) => {
		const f = fixture();
		await expect(
			claimGenerationOutputTransferTransaction({ ...input, ...override }, f.client as never),
		).rejects.toThrow();
		expect(f.client.$transaction).not.toHaveBeenCalled();
	});

	it.each([
		{ guest: { deleteAfter: new Date(now.getTime() + 60_000) } },
		{ mimeType: "video/mp4" },
	])("reroutes excluded transfer types before allocation: %j", async (override) => {
		const f = fixture();
		await expect(
			claimGenerationOutputTransferTransaction({ ...input, ...override }, f.client as never),
		).resolves.toEqual({ outcome: "REQUIRES_HEAVY" });
		expect(f.client.$transaction).not.toHaveBeenCalled();
	});

	it.each([false, true])(
		"a lost job fence prevents all binding and quota writes (fresh=%s)",
		async (fresh) => {
			vi.stubEnv("MEDIA_STORAGE_FRESH_READ_ENABLED", String(fresh));
			const f = fixture({ eligible: false });
			await expect(
				claimGenerationOutputTransferTransaction(input, f.client as never),
			).resolves.toEqual({ outcome: "REQUIRES_HEAVY" });
			expect(f.order).toEqual(["owner-lock", "owner-fence", "job-fence"]);
			const ordinary = fixture({ eligible: false });
			await expect(
				claimGenerationOutputTransferTransaction(
					{ ...input, storageReservation: undefined, streamingTransfersOnly: false },
					ordinary.client as never,
				),
			).rejects.toThrow("GENERATION_JOB_NOT_FINALIZING_FOR_OUTPUT");
			expect(ordinary.order).toEqual(["job-fence"]);
		},
	);
	it.each([false, true])(
		"a zero-byte placeholder can only be reclaimed, never newly reserved (fresh=%s)",
		async (fresh) => {
			vi.stubEnv("MEDIA_STORAGE_FRESH_READ_ENABLED", String(fresh));
			const f = fixture({
				asset: {
					...input,
					id: input.assetId,
					ownerType: "USER",
					kind: "OUTPUT",
					verificationEngine: "legacy",
					status: "VERIFYING",
					byteSize: 0n,
					checksum: null,
					retentionClass: "ACCOUNT",
					deleteAfter: null,
					deletedAt: null,
					finalizedAt: null,
					outputTransferToken: null,
				},
			});
			const result = await claimGenerationOutputTransferTransaction(
				{ ...input, storageReservation: undefined },
				f.client as never,
			);
			expect(result).toMatchObject({ outcome: "CLAIMED", freshAsset: false });
			expect(f.order).toEqual(["job-fence", "binding-lock", "read", "reclaim+bind"]);
		},
	);

	it.each([false, true])(
		"rejects a foreign verification engine before reserving (fresh=%s)",
		async (freshRead) => {
			vi.stubEnv("MEDIA_STORAGE_FRESH_READ_ENABLED", String(freshRead));
			const f = fixture({ asset: { id: input.assetId, verificationEngine: "video-workflow-v1" } });
			await expect(
				claimGenerationOutputTransferTransaction(input, f.client as never),
			).rejects.toThrow("GENERATION_OUTPUT_ASSET_CONFLICT");
			expect(f.order).toEqual(["owner-lock", "owner-fence", "job-fence", "binding-lock", "read"]);
		},
	);
});
