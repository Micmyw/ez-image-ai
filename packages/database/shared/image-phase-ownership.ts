/** Private orchestration identity; never a moderation verdict or provider acceptance. */
export interface ImagePhaseOwner {
	workflowId: string;
	phaseKey: string;
	epoch: number;
}

export interface ImagePhaseContext {
	workflowId?: string;
	phaseOwner?: ImagePhaseOwner;
}

export interface ImagePhaseWakeResult {
	status: "ready" | "recorded" | "terminal" | "invalid";
	phaseOwner?: ImagePhaseOwner;
}

export type ImageWorkflowPhase =
	| { kind: "verification"; assetId: string; generation: number }
	| { kind: "generation"; attemptId: string };

export interface ImagePhaseIdentity {
	phaseKind: ImageWorkflowPhase["kind"];
	subjectId: string;
	generation: number;
}

export interface ImagePhaseLease extends ImagePhaseOwner {
	leasedUntil: Date;
}

export interface ImagePhaseClaim {
	owned: boolean;
	phaseOwner?: ImagePhaseOwner;
}

// Covers the existing 300-second execution lease and at most 60 seconds of
// durable waiting. Every owned tick renews it; timeout recovery may take over.
export const IMAGE_PHASE_OWNER_LEASE_MS = 600_000;

export function imagePhaseIdentity(phase: ImageWorkflowPhase): ImagePhaseIdentity {
	const subjectId = phase.kind === "verification" ? phase.assetId : phase.attemptId;
	const generation = phase.kind === "verification" ? phase.generation : 0;
	if (
		!["verification", "generation"].includes(phase.kind) ||
		typeof subjectId !== "string" ||
		!/^[a-zA-Z0-9_-]{1,128}$/.test(subjectId) ||
		!Number.isSafeInteger(generation) ||
		generation < (phase.kind === "verification" ? 1 : 0)
	)
		throw new Error("INVALID_IMAGE_WORKFLOW_PHASE");
	return { phaseKind: phase.kind, subjectId, generation };
}

export function imagePhaseOwner(lease: ImagePhaseLease): ImagePhaseOwner {
	return { workflowId: lease.workflowId, phaseKey: lease.phaseKey, epoch: lease.epoch };
}

export function sameImagePhaseOwner(left: ImagePhaseOwner, right: ImagePhaseOwner): boolean {
	return (
		left.workflowId === right.workflowId &&
		left.phaseKey === right.phaseKey &&
		left.epoch === right.epoch
	);
}

export function assertImageWorkflowId(workflowId: string) {
	if (!/^[a-zA-Z0-9_-]{1,128}$/.test(workflowId)) throw new Error("INVALID_IMAGE_WORKFLOW_ID");
}

/** Only for an attempt created atomically with its owner. An existing attempt
 * must always use the epoch-aware acquisition below. */
export function initialImagePhaseOwner(workflowId: string): ImagePhaseOwner {
	assertImageWorkflowId(workflowId);
	return { phaseKey: crypto.randomUUID(), workflowId, epoch: 1 };
}

/** The caller holds the authoritative asset-generation or attempt lock. */
export async function acquireImagePhaseOwnership(
	input: {
		phase: ImageWorkflowPhase;
		workflowId: string;
		expectedOwner?: ImagePhaseOwner;
		businessLeasedUntil?: Date | null;
	},
	query: (
		strings: TemplateStringsArray,
		...values: (string | number | boolean | Date | null)[]
	) => Promise<Record<string, unknown>[]>,
): Promise<ImagePhaseClaim> {
	assertImageWorkflowId(input.workflowId);
	const { phaseKind, subjectId, generation } = imagePhaseIdentity(input.phase);
	const { workflowId, expectedOwner: expected } = input;
	// Also lock the lease itself before sampling time. A caller queued behind
	// maintenance cannot revive an expired epoch. A missing row is fenced by
	// the subject lock plus the unique index. Expected owners never acquire.
	const rows = await query`
		WITH locked AS MATERIALIZED (
			SELECT "phaseKey", "workflowId", epoch, "leasedUntil" FROM media_workflow_phase_owner
			WHERE "phaseKind"=${phaseKind} AND "subjectId"=${subjectId} AND generation=${generation}
			FOR NO KEY UPDATE
		), observed AS MATERIALIZED (
			SELECT l.*, clock_timestamp() AS checked FROM (VALUES (1)) anchor(n) LEFT JOIN locked l ON true
		), candidate AS (
			SELECT *, ("leasedUntil">checked) IS TRUE AS live FROM observed
		), granted AS (
			INSERT INTO media_workflow_phase_owner AS holder
				("phaseKey","phaseKind","subjectId",generation,"workflowId",epoch,"leasedUntil","createdAt","updatedAt")
			SELECT COALESCE("phaseKey",gen_random_uuid()::text),${phaseKind},${subjectId},${generation},${workflowId},
				CASE WHEN live THEN epoch ELSE COALESCE(epoch,0)+1 END,
				checked+${IMAGE_PHASE_OWNER_LEASE_MS}*interval '1 millisecond',checked,checked
			FROM candidate
			WHERE CASE WHEN live THEN "workflowId"=${workflowId} AND (${!expected} OR
				(${expected?.workflowId === workflowId} AND "phaseKey"=${expected?.phaseKey ?? null} AND epoch=${expected?.epoch ?? null}::int))
				ELSE ${!expected} AND COALESCE(${input.businessLeasedUntil ?? null}::timestamptz<=checked,true) END
			ON CONFLICT ("phaseKind","subjectId",generation) DO UPDATE
				SET "workflowId"=EXCLUDED."workflowId",epoch=EXCLUDED.epoch,"leasedUntil"=EXCLUDED."leasedUntil","updatedAt"=EXCLUDED."updatedAt"
				WHERE holder."phaseKey"=EXCLUDED."phaseKey"
			RETURNING "phaseKey","workflowId",epoch
		)
		SELECT true AS owned,* FROM granted
		UNION ALL SELECT false,"phaseKey","workflowId",epoch FROM candidate WHERE live AND NOT EXISTS (SELECT 1 FROM granted)`;
	if (rows.length === 0) return { owned: false };
	const row = rows[0]!;
	const { owned, phaseKey, workflowId: holder, epoch } = row;
	if (
		rows.length !== 1 ||
		typeof owned !== "boolean" ||
		typeof phaseKey !== "string" ||
		!phaseKey ||
		typeof holder !== "string" ||
		!holder ||
		typeof epoch !== "number" ||
		!Number.isSafeInteger(epoch) ||
		epoch < 1
	)
		throw new Error("INVALID_IMAGE_PHASE_CLAIM");
	return { owned, phaseOwner: { phaseKey, workflowId: holder, epoch } };
}
