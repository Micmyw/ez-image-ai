import type { SqlExecutor } from "../../client";

/** Called inside the same serializable transaction as reservation settlement. */
export async function claimOutputModerationGraceInTransaction(
	input: { accountId: string; jobId: string },
	tx: SqlExecutor,
): Promise<boolean> {
	const count = await tx.$executeRaw`
		UPDATE credit_account SET "outputModerationGraceJobId"=${input.jobId},version=version+1,"updatedAt"=clock_timestamp()
		WHERE id=${input.accountId} AND "outputModerationGraceJobId" IS NULL`;
	if (count === 1) return true;
	const [account] = await tx.$queryRaw<Array<{ outputModerationGraceJobId: string | null }>>`
		SELECT "outputModerationGraceJobId" FROM credit_account WHERE id=${input.accountId}`;
	if (!account) throw new Error("Credit account not found");
	return account.outputModerationGraceJobId === input.jobId;
}
