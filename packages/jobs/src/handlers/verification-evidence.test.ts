import { appendVerificationEvidence } from "@repo/database";
import { describe, expect, it, vi } from "vitest";

const proof = {
	assetId: "asset",
	assetChecksum: "a".repeat(64),
	verificationGeneration: 1,
	attemptNumber: 1,
	evidenceKind: "OUTPUT" as const,
	provider: "seeapi",
	providerTaskId: "task",
	ruleVersion: "rule",
	policyVersion: "policy",
	status: "APPROVED" as const,
	reasonCode: "SAFE",
	rawEnvelope: { decision: "ALLOW", source: "original" },
};

function fixture() {
	const rows = new Map<string, { rawEnvelope: unknown }>();
	const insert = vi.fn(async ({ text, values }: { text: string; values: unknown[] }) => {
		expect(text).toContain(
			'ON CONFLICT ("assetId","verificationGeneration","attemptNumber") DO NOTHING',
		);
		expect(text).not.toMatch(/SELECT|DO UPDATE/);
		const [assetId, , generation, attempt] = values;
		const key = [assetId, generation, attempt].join(":");
		if (rows.has(key)) return 0;
		rows.set(key, { rawEnvelope: JSON.parse(String(values.at(-2))) });
		return 1;
	});
	return { rows, insert, tx: { $executeRaw: insert } };
}

describe("append-only verification evidence", () => {
	it("uses the unique insert instead of a separate existence read and preserves a different duplicate proof", async () => {
		const f = fixture();
		await appendVerificationEvidence(f.tx as never, proof);
		const original = structuredClone([...f.rows.values()][0]);
		await appendVerificationEvidence(f.tx as never, {
			...proof,
			assetChecksum: "b".repeat(64),
			providerTaskId: "other-task",
			status: "REJECTED",
			rawEnvelope: { decision: "REJECT", source: "conflicting" },
		});
		expect(f.insert).toHaveBeenCalledTimes(2);
		expect([...f.rows.values()]).toEqual([original]);
	});

	it("accepts concurrent idempotent appends without overwriting the winning proof", async () => {
		const f = fixture();
		await expect(
			Promise.all([
				appendVerificationEvidence(f.tx as never, proof),
				appendVerificationEvidence(f.tx as never, {
					...proof,
					rawEnvelope: { decision: "ALLOW", source: "duplicate" },
				}),
			]),
		).resolves.toEqual([undefined, undefined]);
		expect([...f.rows.values()]).toMatchObject([{ rawEnvelope: proof.rawEnvelope }]);
	});
});
