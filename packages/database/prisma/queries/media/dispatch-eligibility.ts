import type { Prisma } from "../../generated/client";

/** Use the same clock that assigned the deadline. Normal-speed jobs need no clock read. */
export async function remainingDispatchWaitMs(
	tx: Pick<Prisma.TransactionClient, "$queryRaw">,
	eligibleAt: Date | null,
) {
	if (!eligibleAt) return 0;
	const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
	if (!clock || !Number.isFinite(clock.now.getTime()))
		throw new Error("DATABASE_CLOCK_UNAVAILABLE");
	return Math.max(0, eligibleAt.getTime() - clock.now.getTime());
}

/** Status readers refresh this estimate. Only the database claim can authorize a send. */
export function generationQueueWait(eligibleAt: Date | null, now = Date.now()) {
	if (!eligibleAt || eligibleAt.getTime() <= now) return undefined;
	return {
		eligibleAt: eligibleAt.toISOString(),
		seconds: Math.ceil((eligibleAt.getTime() - now) / 1000),
	};
}
