import { Prisma } from "#prisma-runtime-client";

import type { SqlExecutor } from "../../request-sql";
import type { MediaTransactionClient } from "./types";

export const GUEST_PRINCIPAL_CAPACITY_CONFIG_KEY =
	"media.guestGeneration.maximumTemporaryPrincipals";

export const guestPrincipalOverride = Prisma.sql`
	SELECT value,version FROM runtime_config_override
	WHERE "configKey"=${GUEST_PRINCIPAL_CAPACITY_CONFIG_KEY} AND active AND "revertedAt" IS NULL
	ORDER BY version DESC LIMIT 1`;

export function assertGuestPrincipalCapacity(value: unknown): asserts value is number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		throw new Error("GUEST_PRINCIPAL_CAPACITY_INVALID");
	}
}

// Acquire in the same order for draft creation and principal issuance. The
// policy and usage belong to a fresh statement after any lock wait.
export async function lockGuestBootstrapCapacity(
	claimHash: string,
	tx: Pick<SqlExecutor, "$executeRaw">,
) {
	await tx.$executeRaw`
		WITH claim AS MATERIALIZED (SELECT pg_advisory_xact_lock(hashtextextended(${claimHash},0)))
		SELECT pg_advisory_xact_lock(hashtextextended('guest-bootstrap-cap:global',0)) FROM claim`;
}

export async function resolveGuestPrincipalCapacity(
	defaultMaximum: number | null,
	client: Pick<SqlExecutor, "$queryRaw">,
) {
	const [override] =
		await client.$queryRaw<Array<{ value: unknown; version: number }>>(guestPrincipalOverride);
	const maximumTemporaryPrincipals = override ? override.value : defaultMaximum;
	if (override || maximumTemporaryPrincipals !== null)
		assertGuestPrincipalCapacity(maximumTemporaryPrincipals);
	return {
		maximumTemporaryPrincipals,
		version: override?.version ?? 0,
		source: override ? ("admin" as const) : ("environment" as const),
	};
}

export async function getAdminGuestPrincipalCapacity(
	defaultMaximum: number | null,
	client: MediaTransactionClient,
) {
	return client.$transaction(
		async (tx) => {
			const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
			const [capacity, anonymousPrincipals, activePrincipalLeases] = await Promise.all([
				resolveGuestPrincipalCapacity(defaultMaximum, tx),
				tx.user.count({ where: { isAnonymous: true } }),
				tx.guestSessionBootstrap.count({
					where: {
						ownerId: null,
						principalLeaseToken: { not: null },
						principalLeaseExpiresAt: { gt: clock!.now },
					},
				}),
			]);
			const used = anonymousPrincipals + activePrincipalLeases;
			return {
				generatedAt: clock!.now.toISOString(),
				...capacity,
				anonymousPrincipals,
				activePrincipalLeases,
				used,
				remaining:
					capacity.maximumTemporaryPrincipals === null
						? null
						: Math.max(0, capacity.maximumTemporaryPrincipals - used),
			};
		},
		{ isolationLevel: "RepeatableRead", maxWait: 5_000, timeout: 20_000 },
	);
}
