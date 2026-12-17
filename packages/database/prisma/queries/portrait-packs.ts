import { Prisma } from "#prisma-runtime-client";

import {
	existingPortraitPackTrial,
	PORTRAIT_PACK_PURCHASE_SQL,
	type PortraitPackTrialInput,
} from "../../shared/portrait-packs";
import { getRequestSqlDatabase, getSnapshotReader, type SnapshotReader } from "../client";

type Receipt = { requestId: string; cardKeys: Prisma.JsonValue };

export async function hasPortraitPackPurchase(userId: string): Promise<boolean> {
	const [result] = await getSnapshotReader().$queryRaw<Array<{ unlocked: boolean }>>`
  WITH viewer AS (SELECT ${userId}::text AS id) ${Prisma.raw(PORTRAIT_PACK_PURCHASE_SQL)}`;
	return result?.unlocked === true;
}

export function getPortraitPackTrials(
	subjectKey: string,
	reader: SnapshotReader = getSnapshotReader(),
) {
	return reader.$queryRaw<Receipt[]>`
  SELECT "requestId", "cardKeys" FROM portrait_pack_trial
  WHERE "subjectKey" = ${subjectKey} ORDER BY slot`;
}

export async function issuePortraitPackTrial(input: PortraitPackTrialInput) {
	return getRequestSqlDatabase().$transaction(
		async (tx) => {
			// Start the snapshot after taking the lock so concurrent opens see the
			// previous receipt. The table also enforces the two allowed slots.
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`portrait-pack-trial:${input.subjectKey}`}, 0))`;
			const issued = await getPortraitPackTrials(input.subjectKey, tx);
			const previous = existingPortraitPackTrial(issued, input.requestId);
			if (previous) return { receipt: previous, used: issued.length };
			const slot = issued.length + 1;
			const [receipt] = await tx.$queryRaw<Receipt[]>`
    INSERT INTO portrait_pack_trial ("subjectKey", slot, "requestId", "cardKeys")
    VALUES (${input.subjectKey}, ${slot}, ${input.requestId}, ${JSON.stringify(input.cardKeys)}::jsonb)
    RETURNING "requestId","cardKeys"`;
			if (!receipt) throw new Error("PORTRAIT_PACK_TRIAL_NOT_PERSISTED");
			return { receipt, used: slot };
		},
		{ isolationLevel: "ReadCommitted", maxWait: 2_000, timeout: 5_000 },
	);
}
