import { IMAGE_SKU_KEYS_BY_PRODUCT, resolvePlanEntitlement } from "@repo/config";
import {
	IMAGE_PASS_PUBLIC_OFFER,
	IMAGE_PASS_THREE_OFFER,
	IMAGE_PASS_GPT_IMAGE_26_BENEFIT_POLICY,
	IMAGE_PASS_ALL_MODELS_BENEFIT_POLICY,
	imagePassCoversSelection,
	imagePassEffectiveSkuKeys,
	isImagePassBenefitPolicy,
	imagePassIncludesModelAccess,
	isImagePassOfferSnapshot,
} from "@repo/config/image-pass";
import {
	imagePassBillingPlanMatchesOffer,
	imagePassOfferAmountMicros,
} from "@repo/config/image-pass.server";

import { Prisma } from "#prisma-runtime-client";

import type { SnapshotReader, SqlExecutor } from "../../client";
import { unreadCountSql } from "../notifications";
import {
	effectiveSubscriptionSql,
	findEffectivePaidSubscription,
	type PaidSubscription,
} from "./effective-subscription";
import type { LedgerReplayRow } from "./idempotency";
import { imageCreditBalanceSql, type ImageCreditBalance } from "./image-credit-access";
import { loginBonusReceiptJoin, matchesLoginBonusReceipt } from "./login-bonus";
import { disabledCatalogKeysSql } from "./model-switches";

export type GenerationFundingSource = "CREDITS" | "IMAGE_PASS";
export interface GenerationFundingReservation {
	id: string;
	amount: bigint;
	status: "ACTIVE" | "SETTLED" | "RELEASED";
	fundingSource: GenerationFundingSource;
}
export async function getGenerationFundingReservation(
	jobId: string,
	tx: SnapshotReader,
	knownCreditReservation?: { id: string; amount: bigint; status: string } | null,
): Promise<GenerationFundingReservation | null> {
	const credit =
		knownCreditReservation === undefined
			? (
					await tx.$queryRaw<Array<Pick<GenerationFundingReservation, "id" | "amount" | "status">>>`
					SELECT id,amount,status::text FROM credit_reservation WHERE "jobId"=${jobId}`
				)[0]
			: knownCreditReservation;
	if (credit) {
		if (!["ACTIVE", "SETTLED", "RELEASED"].includes(credit.status))
			throw new Error("GENERATION_FUNDING_CONFLICT");
		return {
			...credit,
			status: credit.status as GenerationFundingReservation["status"],
			fundingSource: "CREDITS",
		};
	}
	return getImagePassReservation(jobId, tx);
}

async function getImagePassReservation(jobId: string, tx: SnapshotReader) {
	const [pass] = await tx.$queryRaw<
		GenerationFundingReservation[]
	>`SELECT r."id",1::bigint AS "amount",r."status",'IMAGE_PASS'::text AS "fundingSource" FROM "image_pass_reservation" r JOIN "generation_job" job ON job."id"=r."jobId" WHERE r."jobId"=${jobId} AND job."fundingSource"='IMAGE_PASS' AND job."creditsReserved"=0 AND job."ownerId"=r."ownerId"`;
	return pass ?? null;
}
function usesLegacySheruAccess(skuKey: unknown, policy: unknown): boolean {
	return (
		skuKey === "nano-banana-2-1k" &&
		(policy === undefined ||
			record(policy)?.version === IMAGE_PASS_GPT_IMAGE_26_BENEFIT_POLICY.version)
	);
}

export async function assertImagePassAvailable(
	input: {
		ownerId: string;
		productKey: string;
		skuKey: unknown;
		requestedOutputCount?: unknown;
		imagePassBenefitPolicy?: unknown;
		outputFormat?: unknown;
		/** Server-derived: the current plan does not include this product. */
		requireModelAccess?: boolean;
	},
	tx: SnapshotReader,
): Promise<void> {
	assertImagePassSelection({ ...input, requestedOutputCount: input.requestedOutputCount ?? 1 });
	assertImagePassBenefitSelection(input);
	// Keep historical quote compatibility; all new quotes use the same model-access policy.
	const legacySheruAccess = usesLegacySheruAccess(input.skuKey, input.imagePassBenefitPolicy);
	const requireModelAccess = input.requireModelAccess && !legacySheruAccess;
	const eligibility = imagePassUnitEligibility(
		input.skuKey,
		input.imagePassBenefitPolicy,
		requireModelAccess,
	);
	const [unit] = await tx.$queryRaw<
		Array<{ id: string; offerSnapshot: unknown }>
	>`SELECT unit."id",g."offerSnapshot" FROM "image_pass_unit" unit JOIN "image_pass_grant" g ON g."id"=unit."grantId" WHERE g."ownerId"=${input.ownerId} AND g."status"='ACTIVE' AND unit."status"='AVAILABLE' AND ${eligibility} LIMIT 1`;
	if (
		!unit ||
		!imagePassCoversSelection({
			offerSnapshot: unit.offerSnapshot,
			skuKey: input.skuKey,
			benefitPolicy: input.imagePassBenefitPolicy,
			outputFormat: input.outputFormat,
		}) ||
		(requireModelAccess && !imagePassIncludesModelAccess(unit.offerSnapshot))
	)
		throw new Error("IMAGE_PASS_INSUFFICIENT");
}
export async function reserveImagePassForJobInTransaction(
	input: { ownerId: string; jobId: string },
	tx: SqlExecutor,
) {
	await lockImagePassOwner(input.ownerId, tx);
	const [job] = await tx.$queryRaw<
		Array<{
			ownerId: string;
			ownerType: string;
			fundingSource: string;
			creditsReserved: bigint;
			productKey: string;
			pricingSnapshot: unknown;
			inputSnapshot: unknown;
			status: string;
		}>
	>`SELECT "ownerId","ownerType","fundingSource","creditsReserved","productKey","pricingSnapshot","inputSnapshot","status" FROM "generation_job" WHERE "id"=${input.jobId} FOR UPDATE`;
	if (!job || job.ownerType !== "USER" || job.ownerId !== input.ownerId)
		throw new Error("IMAGE_PASS_OWNER_INVALID");
	if (
		job.fundingSource !== "IMAGE_PASS" ||
		job.creditsReserved !== 0n ||
		generationFundingSource(job.pricingSnapshot) !== "IMAGE_PASS"
	)
		throw new Error("GENERATION_FUNDING_CONFLICT");
	const snapshot = record(job.pricingSnapshot);
	const policy = record(snapshot?.settlementPolicy);
	assertImagePassSelection({
		productKey: job.productKey,
		skuKey: snapshot?.skuKey,
		requestedOutputCount: policy?.requestedOutputCount,
	});
	const replay = await getImagePassReservation(input.jobId, tx);
	if (replay) return replay;
	const benefitSelection = {
		skuKey: snapshot?.skuKey,
		imagePassBenefitPolicy: snapshot?.imagePassBenefitPolicy,
		outputFormat: record(job.inputSnapshot)?.outputFormat,
	};
	assertImagePassBenefitSelection(benefitSelection);
	if (!["RESERVED", "DISPATCH_QUEUED"].includes(job.status))
		throw new Error("IMAGE_PASS_UNAVAILABLE");
	// The selected unit itself must authorize the product. An earlier quote can
	// observe a new pass while an older FIFO pass still requires a subscription.
	// Recheck after owner/job lock waits using database time, preserving replay above.
	const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
	if (!clock) throw new Error("IMAGE_PASS_UNAVAILABLE");
	const subscription = await findEffectivePaidSubscription(
		{ ownerType: "USER", ownerId: input.ownerId, now: clock.now },
		tx,
	);
	const entitlement = resolvePlanEntitlement(subscription?.plan.metadata, subscription?.plan.name);
	const requireModelAccess =
		!usesLegacySheruAccess(snapshot?.skuKey, snapshot?.imagePassBenefitPolicy) &&
		(!entitlement.allowedProducts.some((key) => key === job.productKey) ||
			(snapshot?.requiresPaidImageAccess === true && !subscription));
	const eligibility = imagePassUnitEligibility(
		benefitSelection.skuKey,
		benefitSelection.imagePassBenefitPolicy,
		requireModelAccess,
	);
	const [unit] = await tx.$queryRaw<
		Array<{ id: string; grantId: string; offerSnapshot: unknown }>
	>`SELECT unit."id",unit."grantId",g."offerSnapshot" FROM "image_pass_unit" unit JOIN "image_pass_grant" g ON g."id"=unit."grantId" WHERE g."ownerId"=${input.ownerId} AND g."status"='ACTIVE' AND unit."status"='AVAILABLE' AND ${eligibility} ORDER BY g."paidAt",g."id",unit."ordinal" LIMIT 1 FOR UPDATE OF unit,g`;
	if (
		!unit ||
		!imagePassCoversSelection({
			offerSnapshot: unit.offerSnapshot,
			skuKey: benefitSelection.skuKey,
			benefitPolicy: benefitSelection.imagePassBenefitPolicy,
			outputFormat: benefitSelection.outputFormat,
		}) ||
		(requireModelAccess && !imagePassIncludesModelAccess(unit.offerSnapshot))
	)
		throw new Error("IMAGE_PASS_INSUFFICIENT");
	const id = crypto.randomUUID();
	await tx.$executeRaw`UPDATE "image_pass_unit" SET "status"='RESERVED' WHERE "id"=${unit.id} AND "status"='AVAILABLE'`;
	await tx.$executeRaw`INSERT INTO "image_pass_reservation" ("id","unitId","jobId","ownerId") VALUES (${id},${unit.id},${input.jobId},${input.ownerId})`;
	await writeImagePassLedger(
		{
			grantId: unit.grantId,
			unitId: unit.id,
			jobId: input.jobId,
			operation: "RESERVE",
			referenceKey: `image-pass:${input.jobId}:reserve`,
		},
		tx,
	);
	return { id, amount: 1n, status: "ACTIVE" as const, fundingSource: "IMAGE_PASS" as const };
}
/** The settlement caller first verifies current moderation evidence under media-verification locks. */
export async function finalizeImagePassReservationInTransaction(
	input: { ownerId: string; jobId: string; hasUsableOutput: boolean },
	tx: SqlExecutor,
): Promise<{ status: "SETTLED" | "RELEASED"; replayed: boolean }> {
	await lockImagePassOwner(input.ownerId, tx);
	const [reservation] = await tx.$queryRaw<
		Array<{
			id: string;
			unitId: string;
			grantId: string;
			status: "ACTIVE" | "SETTLED" | "RELEASED";
			grantStatus: string;
			ownerId: string;
			jobOwner: string;
			ownerType: string;
			fundingSource: string;
			creditsReserved: bigint;
			jobStatus: string;
			failureCode: string | null;
		}>
	>`SELECT r."id",r."unitId",unit."grantId",r."status",g."status" AS "grantStatus",r."ownerId",job."ownerId" AS "jobOwner",job."ownerType",job."fundingSource",job."creditsReserved",job."status" AS "jobStatus",job."failureCode" FROM "image_pass_reservation" r JOIN "image_pass_unit" unit ON unit."id"=r."unitId" JOIN "image_pass_grant" g ON g."id"=unit."grantId" JOIN "generation_job" job ON job."id"=r."jobId" WHERE r."jobId"=${input.jobId} FOR UPDATE OF r,unit,g,job`;
	if (
		!reservation ||
		reservation.ownerId !== input.ownerId ||
		reservation.jobOwner !== input.ownerId ||
		reservation.ownerType !== "USER"
	)
		throw new Error("IMAGE_PASS_OWNER_INVALID");
	if (reservation.fundingSource !== "IMAGE_PASS" || reservation.creditsReserved !== 0n)
		throw new Error("GENERATION_FUNDING_CONFLICT");
	if (reservation.status !== "ACTIVE") {
		if (reservation.status === "RELEASED" && input.hasUsableOutput)
			throw new Error("IMAGE_PASS_FINALIZATION_CONFLICT");
		return { status: reservation.status, replayed: true };
	}
	if (!["FINALIZING", "CANCELED"].includes(reservation.jobStatus))
		throw new Error("IMAGE_PASS_OUTCOME_UNCERTAIN");
	const [outputs] = await tx.$queryRaw<
		Array<{ total: bigint; ready: bigint; readyState: bigint; pending: bigint }>
	>`SELECT COUNT(*) AS "total",COUNT(*) FILTER (WHERE asset."status"='READY') AS "readyState",COUNT(*) FILTER (WHERE asset."ownerType"='USER' AND asset."ownerId"=${input.ownerId} AND asset."kind"='OUTPUT' AND asset."status"='READY' AND asset."deletedAt" IS NULL AND (asset."deleteAfter" IS NULL OR asset."deleteAfter">CURRENT_TIMESTAMP) AND asset."verificationValidUntil">CURRENT_TIMESTAMP AND asset."finalizedAt" IS NOT NULL AND asset."byteSize">0 AND asset."mimeType" LIKE 'image/%' AND asset."checksum"=binding."assetChecksum") AS "ready",COUNT(*) FILTER (WHERE asset."status" IN ('UPLOADING','VERIFYING')) AS "pending" FROM "generation_job_asset" binding JOIN "media_asset" asset ON asset."id"=binding."assetId" WHERE binding."jobId"=${input.jobId} AND binding."role"='OUTPUT'`;
	if (input.hasUsableOutput) {
		if (outputs?.total !== 1n) throw new Error("IMAGE_PASS_OUTPUT_COUNT_INVALID");
		if (outputs.ready !== 1n) throw new Error("IMAGE_PASS_OUTPUT_NOT_USABLE");
	} else {
		const [attempts] = await tx.$queryRaw<
			Array<{ uncertain: boolean; succeeded: boolean }>
		>`SELECT EXISTS(SELECT 1 FROM "generation_attempt" WHERE "jobId"=${input.jobId} AND ("uncertainSubmission" OR "status" IN ('SUBMISSION_UNCERTAIN','SUBMITTED','RUNNING','NEEDS_RECONCILIATION'))) AS "uncertain",EXISTS(SELECT 1 FROM "generation_attempt" WHERE "jobId"=${input.jobId} AND "status"='SUCCEEDED') AS "succeeded"`;
		if (
			(outputs?.readyState ?? 0n) > 0n ||
			(outputs?.pending ?? 0n) > 0n ||
			attempts?.uncertain ||
			(attempts?.succeeded &&
				outputs?.total === 0n &&
				reservation.failureCode !== "IMAGE_PASS_OUTPUT_CARDINALITY_INVALID")
		)
			throw new Error("IMAGE_PASS_OUTCOME_UNCERTAIN");
	}
	const status = input.hasUsableOutput ? "SETTLED" : "RELEASED";
	const unitStatus = input.hasUsableOutput
		? "CONSUMED"
		: reservation.grantStatus === "ACTIVE"
			? "AVAILABLE"
			: "REVOKED";
	await tx.$executeRaw`UPDATE "image_pass_reservation" SET "status"=${status},"finalizedAt"=CURRENT_TIMESTAMP WHERE "id"=${reservation.id} AND "status"='ACTIVE'`;
	await tx.$executeRaw`UPDATE "image_pass_unit" SET "status"=${unitStatus} WHERE "id"=${reservation.unitId} AND "status"='RESERVED'`;
	await writeImagePassLedger(
		{
			grantId: reservation.grantId,
			unitId: reservation.unitId,
			jobId: input.jobId,
			operation: input.hasUsableOutput ? "CONSUME" : "RELEASE",
			referenceKey: `image-pass:${input.jobId}:finalize`,
			metadata: { unitStatus },
		},
		tx,
	);
	return { status, replayed: false };
}
export async function revokeImagePassPurchaseInTransaction(
	input: {
		provider: "paypal";
		providerPaymentId: string;
		providerAdjustmentId: string;
		amountMicros: bigint;
		currency: string;
		occurredAt: Date;
		kind: "REFUND" | "DISPUTE";
	},
	tx: Prisma.TransactionClient,
): Promise<{ replayed: boolean }> {
	if (
		input.provider !== "paypal" ||
		!input.providerPaymentId ||
		!input.providerAdjustmentId ||
		input.amountMicros <= 0n ||
		input.currency !== "USD" ||
		!["REFUND", "DISPUTE"].includes(input.kind) ||
		!Number.isFinite(input.occurredAt.getTime())
	)
		throw new Error("IMAGE_PASS_ADJUSTMENT_INVALID");
	await lockImagePassPayment(input.providerPaymentId, tx);
	const grant = await getImagePassPurchaseByProviderPayment(input, tx);
	if (!grant) throw new Error("PAYMENT_PROVIDER_CHECKOUT_CORRELATION_MISSING");
	if (input.amountMicros > grant.paidAmountMicros) throw new Error("IMAGE_PASS_ADJUSTMENT_INVALID");
	await lockImagePassOwner(grant.ownerId, tx);
	const [existing] = await tx.$queryRaw<
		Array<{ grantId: string; kind: string; amountMicros: bigint; currency: string }>
	>`SELECT "grantId","kind","amountMicros","currency" FROM "image_pass_adjustment" WHERE "provider"='paypal' AND "providerAdjustmentId"=${input.providerAdjustmentId}`;
	if (existing) {
		if (
			existing.grantId !== grant.id ||
			existing.kind !== input.kind ||
			existing.amountMicros !== input.amountMicros ||
			existing.currency !== input.currency
		)
			throw new Error("IMAGE_PASS_ADJUSTMENT_BINDING_CONFLICT");
		return { replayed: true };
	}
	await tx.$executeRaw`INSERT INTO "image_pass_adjustment" ("id","grantId","provider","providerAdjustmentId","kind","amountMicros","currency","occurredAt") VALUES (${crypto.randomUUID()},${grant.id},'paypal',${input.providerAdjustmentId},${input.kind},${input.amountMicros},'USD',${input.occurredAt})`;
	await tx.$executeRaw`UPDATE "image_pass_grant" SET "status"='FROZEN' WHERE "id"=${grant.id}`;
	const units = await tx.$queryRaw<
		Array<{ id: string }>
	>`UPDATE "image_pass_unit" SET "status"='REVOKED' WHERE "grantId"=${grant.id} AND "status"='AVAILABLE' RETURNING "id"`;
	for (const unit of units)
		await writeImagePassLedger(
			{
				grantId: grant.id,
				unitId: unit.id,
				operation: "REVOKE",
				referenceKey: `image-pass:${input.providerAdjustmentId}:revoke:${unit.id}`,
				metadata: { kind: input.kind },
			},
			tx,
		);
	await writeImagePassLedger(
		{
			grantId: grant.id,
			operation: "FREEZE",
			referenceKey: `image-pass:${input.providerAdjustmentId}:freeze`,
			metadata: { kind: input.kind },
		},
		tx,
	);
	return { replayed: false };
}
export interface FulfillImagePassPurchaseInput {
	checkoutIntentId: string;
	provider: "paypal";
	providerPaymentId: string;
	providerOrderId: string;
	amountMicros: bigint;
	currency: string;
	occurredAt: Date;
	paymentEventId?: string;
}
export async function fulfillImagePassPurchaseInTransaction(
	input: FulfillImagePassPurchaseInput,
	tx: Prisma.TransactionClient,
): Promise<{ created: boolean; grantId: string }> {
	if (
		input.provider !== "paypal" ||
		input.amountMicros <= 0n ||
		input.currency !== "USD" ||
		!input.providerPaymentId ||
		!input.providerOrderId ||
		!Number.isFinite(input.occurredAt.getTime())
	)
		throw new Error("IMAGE_PASS_PAYMENT_INVALID");
	await lockImagePassPayment(input.providerPaymentId, tx);
	const existing = await tx.$queryRaw<
		Array<{
			id: string;
			checkoutIntentId: string;
			providerOrderId: string;
			providerPaymentId: string;
			paidAmountMicros: bigint;
			currency: string;
		}>
	>`
		SELECT "id","checkoutIntentId","providerOrderId","providerPaymentId","paidAmountMicros","currency" FROM "image_pass_grant"
		WHERE "provider"='paypal' AND ("providerPaymentId"=${input.providerPaymentId} OR "providerOrderId"=${input.providerOrderId} OR "checkoutIntentId"=${input.checkoutIntentId})`;
	if (existing.length) {
		const grant = existing[0]!;
		if (
			existing.length !== 1 ||
			grant.checkoutIntentId !== input.checkoutIntentId ||
			grant.providerOrderId !== input.providerOrderId ||
			grant.providerPaymentId !== input.providerPaymentId ||
			grant.paidAmountMicros !== input.amountMicros ||
			grant.currency !== input.currency
		)
			throw new Error("IMAGE_PASS_PAYMENT_BINDING_CONFLICT");
		return { created: false, grantId: grant.id };
	}
	const [intent] = await tx.$queryRaw<
		Array<{
			id: string;
			ownerType: string;
			ownerId: string;
			submittedByUserId: string;
			provider: string;
			providerOrderId: string | null;
			productKind: string;
			status: string;
			interval: string;
			planKey: string;
			imagePassOfferSnapshot: unknown;
			attribution: unknown;
			planProvider: string;
			providerPriceId: string;
			planProductKind: string;
			planName: string;
			priceMicros: bigint;
			currency: string;
			creditsPerPeriod: bigint;
			metadata: unknown;
		}>
	>`
		SELECT intent.*,plan."provider" AS "planProvider",plan."providerPriceId",plan."productKind"::text AS "planProductKind",plan."name" AS "planName",plan."priceMicros",plan."currency",plan."creditsPerPeriod",plan."metadata"
		FROM "payment_checkout_intent" intent JOIN "billing_plan" plan ON plan."id"=intent."billingPlanId"
		WHERE intent."id"=${input.checkoutIntentId} FOR UPDATE OF intent`;
	if (!intent) throw new Error("PAYMENT_PROVIDER_CHECKOUT_CORRELATION_MISSING");
	if (imagePassOfferAmountMicros(intent.imagePassOfferSnapshot) !== input.amountMicros)
		throw new Error("IMAGE_PASS_PAYMENT_INVALID");
	if (
		intent.provider !== "paypal" ||
		intent.ownerType !== "USER" ||
		intent.ownerId !== intent.submittedByUserId ||
		intent.productKind !== "IMAGE_PASS" ||
		intent.interval !== "one-time" ||
		intent.providerOrderId !== input.providerOrderId ||
		intent.status !== "PROVIDER_PENDING" ||
		!isImagePassOfferSnapshot(intent.imagePassOfferSnapshot) ||
		intent.planKey !== intent.imagePassOfferSnapshot.offerKey ||
		!imagePassBillingPlanMatchesOffer(
			{
				provider: intent.planProvider,
				providerPriceId: intent.providerPriceId,
				productKind: intent.planProductKind,
				name: intent.planName,
				priceMicros: intent.priceMicros,
				currency: intent.currency,
				creditsPerPeriod: intent.creditsPerPeriod,
				metadata: intent.metadata,
			},
			intent.imagePassOfferSnapshot,
		)
	)
		throw new Error("IMAGE_PASS_PAYMENT_BINDING_CONFLICT");
	await lockImagePassOwner(intent.ownerId, tx);
	const duplicate = await tx.$queryRaw<
		Array<{ id: string }>
	>`SELECT "id" FROM "image_pass_grant" WHERE "checkoutIntentId"=${input.checkoutIntentId}`;
	if (duplicate.length) throw new Error("IMAGE_PASS_PAYMENT_BINDING_CONFLICT");
	const grantId = crypto.randomUUID();
	const purchaseId = crypto.randomUUID();
	await tx.$executeRaw`INSERT INTO "purchase" ("id","provider","type","productKind","customerId","priceId","status","userId","createdAt","updatedAt","attribution") VALUES (${purchaseId},'paypal','ONE_TIME','IMAGE_PASS',${`paypal:image-pass:${input.providerPaymentId}`},${intent.providerPriceId},'completed',${intent.ownerId},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,${JSON.stringify(intent.attribution ?? null)}::jsonb)`;
	await tx.$executeRaw`INSERT INTO "image_pass_grant" ("id","checkoutIntentId","purchaseId","ownerId","provider","providerOrderId","providerPaymentId","paidAmountMicros","currency","offerSnapshot","paidAt") VALUES (${grantId},${input.checkoutIntentId},${purchaseId},${intent.ownerId},'paypal',${input.providerOrderId},${input.providerPaymentId},${input.amountMicros},'USD',${JSON.stringify(intent.imagePassOfferSnapshot)}::jsonb,${input.occurredAt})`;
	for (let ordinal = 1; ordinal <= intent.imagePassOfferSnapshot.units; ordinal++) {
		const unitId = crypto.randomUUID();
		await tx.$executeRaw`INSERT INTO "image_pass_unit" ("id","grantId","ordinal") VALUES (${unitId},${grantId},${ordinal})`;
		await writeImagePassLedger(
			{
				grantId,
				unitId,
				operation: "GRANT",
				referenceKey: `image-pass:${grantId}:grant:${ordinal}`,
				metadata: { paymentEventId: input.paymentEventId ?? null },
			},
			tx,
		);
	}
	await tx.$executeRaw`UPDATE "payment_checkout_intent" SET "status"='COMPLETED',"activeScopeKey"=NULL,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=${input.checkoutIntentId} AND "status"='PROVIDER_PENDING'`;
	return { created: true, grantId };
}
interface PassTotals {
	available: bigint;
	reserved: bigint;
	consumed: bigint;
	revoked: bigint;
	offers: unknown[];
}

function imagePassBalanceSql(ownerId: string) {
	return Prisma.sql`
 SELECT COUNT(*) FILTER (WHERE unit.status='AVAILABLE' AND g.status='ACTIVE') AS available,
  COUNT(*) FILTER (WHERE unit.status='RESERVED') AS reserved,
  COUNT(*) FILTER (WHERE unit.status='CONSUMED') AS consumed,
  COUNT(*) FILTER (WHERE unit.status='REVOKED') AS revoked,
  COALESCE(jsonb_agg(DISTINCT g."offerSnapshot") FILTER (
    WHERE unit.status='AVAILABLE' AND g.status='ACTIVE'
  ),'[]'::jsonb) AS offers
 FROM image_pass_grant g JOIN image_pass_unit unit ON unit."grantId"=g.id
 WHERE g."ownerId"=${ownerId}`;
}

function passBalance({ available, reserved, consumed, revoked, offers }: PassTotals) {
	const allowed = new Set<string>();
	const independent = new Set<string>();
	for (const snapshot of offers) {
		// Historical USD 1 grants never acquire a subscription waiver.
		const modelAccess = imagePassIncludesModelAccess(snapshot);
		for (const key of imagePassEffectiveSkuKeys(snapshot, IMAGE_PASS_ALL_MODELS_BENEFIT_POLICY)) {
			allowed.add(key);
			if (modelAccess) independent.add(key);
		}
	}
	return {
		available: Number(available),
		reserved: Number(reserved),
		consumed: Number(consumed),
		revoked: Number(revoked),
		availableSkuKeys: [...allowed].sort(),
		subscriptionFreeSkuKeys: [...independent].sort(),
	};
}

export async function getImagePassBalance({ ownerId }: { ownerId: string }, tx: SnapshotReader) {
	const [row] = await tx.$queryRaw<PassTotals[]>`${imagePassBalanceSql(ownerId)}`;
	return passBalance(row!);
}

type EditorSubscription =
	| ({ paidId: string } & Pick<PaidSubscription, "status" | "currentPeriodEnd" | "graceEndsAt">)
	| { paidId?: null };

/** Keep pass units and lots in separate aggregates so they never multiply each other. */
export async function getImageFundingBalance(
	ownerId: string,
	tx: SnapshotReader,
	{
		checkLoginBonus = false,
		editor = false,
		videoKeys,
	}: {
		checkLoginBonus?: boolean;
		editor?: boolean;
		videoKeys?: readonly string[];
	} = {},
	now = new Date(),
) {
	// The desktop editor can reuse the effective subscription selected for
	// storage limits. Keep the optional video metadata out of balance polls.
	const video =
		editor && videoKeys?.length
			? Prisma.sql`, ${disabledCatalogKeysSql(videoKeys)} AS "disabledVideoKeys",
			paid.id AS "paidId", paid.status, paid."graceEndsAt", paid."currentPeriodEnd"`
			: Prisma.empty;
	// A negative result on the owner index proves the recent image queue is empty.
	// Checking for any job avoids scanning a user's whole video history.
	const navigation = editor
		? Prisma.sql`, json_build_object(
		'unread', (${unreadCountSql(ownerId)}),
		'hasPurchases', EXISTS (SELECT 1 FROM purchase WHERE "userId"=${ownerId}),
		'hasJobs', EXISTS (SELECT 1 FROM generation_job WHERE "ownerType"='USER' AND "ownerId"=${ownerId})
	) AS navigation`
		: Prisma.empty;
	const [row] = await tx.$queryRaw<
		(ImageCreditBalance &
			PassTotals & {
				paidPlan: PaidSubscription["plan"] | null;
				disabledVideoKeys?: string[];
				navigation?: { unread: number; hasPurchases: boolean; hasJobs: boolean };
			} & EditorSubscription &
			(LedgerReplayRow | { id: null }))[]
	>`
  SELECT credits.*, passes.*, paid.plan AS "paidPlan", ${
		checkLoginBonus ? Prisma.sql`receipt.*` : Prisma.sql`NULL::text AS id`
	}${navigation}${video}
  FROM (${imageCreditBalanceSql(ownerId)}) credits
  CROSS JOIN (${imagePassBalanceSql(ownerId)}) passes
  LEFT JOIN (${effectiveSubscriptionSql({ ownerType: "USER", ownerId, now })}) paid ON true
  ${checkLoginBonus ? loginBonusReceiptJoin(ownerId) : Prisma.empty}`;
	if (!row) throw new Error("IMAGE_FUNDING_BALANCE_UNAVAILABLE");
	const { spendableCredits, reservedCredits, creditDebt, version, hasPaidCredits } = row;
	const subscription: PaidSubscription | null =
		row.paidId && row.paidPlan
			? {
					id: row.paidId,
					ownerType: "USER",
					ownerId,
					plan: row.paidPlan,
					status: row.status,
					currentPeriodEnd: row.currentPeriodEnd,
					graceEndsAt: row.graceEndsAt,
				}
			: null;
	return {
		spendableCredits,
		reservedCredits,
		creditDebt,
		version,
		hasPaidCredits,
		paidPlan: row.paidPlan,
		navigation: row.navigation,
		video: row.disabledVideoKeys && {
			ownerId,
			disabledKeys: new Set(row.disabledVideoKeys),
			subscription,
			now,
		},
		imagePass: passBalance(row),
		needsLoginBonus: checkLoginBonus && (!row.id || !matchesLoginBonusReceipt(row, ownerId)),
	};
}

export interface ImagePassPurchase {
	id: string;
	checkoutIntentId: string;
	providerOrderId: string;
	ownerId: string;
	status: "ACTIVE" | "FROZEN";
	paidAmountMicros: bigint;
}
export async function getImagePassPurchaseByProviderPayment(
	input: { provider: "paypal"; providerPaymentId: string },
	tx: Prisma.TransactionClient,
): Promise<ImagePassPurchase | null> {
	const [row] = await tx.$queryRaw<
		ImagePassPurchase[]
	>`SELECT "id","checkoutIntentId","providerOrderId","ownerId","status","paidAmountMicros" FROM "image_pass_grant" WHERE "provider"=${input.provider} AND "providerPaymentId"=${input.providerPaymentId}`;
	return row ?? null;
}
export async function getImagePassPurchaseForCheckoutIntent(
	input: { checkoutIntentId: string; ownerType: "USER"; ownerId: string },
	tx: Prisma.TransactionClient,
): Promise<ImagePassPurchase | null> {
	if (input.ownerType !== "USER") throw new Error("IMAGE_PASS_OWNER_INVALID");
	const [row] = await tx.$queryRaw<
		ImagePassPurchase[]
	>`SELECT "id","checkoutIntentId","providerOrderId","ownerId","status","paidAmountMicros" FROM "image_pass_grant" WHERE "checkoutIntentId"=${input.checkoutIntentId} AND "ownerId"=${input.ownerId}`;
	return row ?? null;
}

async function lockImagePassPayment(
	providerPaymentId: string,
	tx: Prisma.TransactionClient,
): Promise<void> {
	await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`image-pass-payment:paypal:${providerPaymentId}`},0))`;
}
async function lockImagePassOwner(ownerId: string, tx: SqlExecutor): Promise<void> {
	await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`image-pass-owner:${ownerId}`},0))`;
}
async function writeImagePassLedger(
	input: {
		grantId: string;
		unitId?: string;
		jobId?: string;
		operation: string;
		referenceKey: string;
		metadata?: Record<string, unknown>;
	},
	tx: SqlExecutor,
): Promise<void> {
	await tx.$executeRaw`INSERT INTO "image_pass_ledger_entry" ("id","grantId","unitId","jobId","operation","referenceKey","metadata") VALUES (${crypto.randomUUID()},${input.grantId},${input.unitId ?? null},${input.jobId ?? null},${input.operation},${input.referenceKey},${JSON.stringify(input.metadata ?? {})}::jsonb)`;
}
export function generationFundingSource(snapshot: unknown): GenerationFundingSource {
	const value = record(snapshot)?.fundingSource;
	if (value === undefined) return "CREDITS";
	if (value !== "CREDITS" && value !== "IMAGE_PASS") throw new Error("GENERATION_FUNDING_CONFLICT");
	return value;
}
export function assertImagePassSelection(input: {
	productKey: string;
	skuKey: unknown;
	requestedOutputCount: unknown;
}): void {
	if (input.requestedOutputCount !== 1) throw new Error("IMAGE_PASS_OUTPUT_COUNT_INVALID");
	const skus = IMAGE_SKU_KEYS_BY_PRODUCT[
		input.productKey as keyof typeof IMAGE_SKU_KEYS_BY_PRODUCT
	] as readonly string[] | undefined;
	if (typeof input.skuKey !== "string" || !skus?.includes(input.skuKey))
		throw new Error("IMAGE_PASS_SELECTION_INVALID");
}

/** Validate the frozen quote policy, never substitute today's policy for an old quote. */
export function assertImagePassBenefitSelection(input: {
	skuKey: unknown;
	imagePassBenefitPolicy?: unknown;
	outputFormat?: unknown;
}): void {
	if (
		!imagePassCoversSelection({
			// This cohort is eligible for every benefit version, including historical quotes.
			offerSnapshot: IMAGE_PASS_THREE_OFFER,
			skuKey: input.skuKey,
			benefitPolicy: input.imagePassBenefitPolicy,
			outputFormat: input.outputFormat,
		})
	)
		throw new Error("IMAGE_PASS_SELECTION_INVALID");
}

/** Match only grants covered by this quote before FIFO selection and locking. */
function imagePassUnitEligibility(skuKey: unknown, policy: unknown, requireModelAccess?: boolean) {
	const expanded =
		isImagePassBenefitPolicy(policy) &&
		typeof skuKey === "string" &&
		(policy.addedSkuKeys as readonly string[]).includes(skuKey);
	const includeFive =
		expanded &&
		"additionalEligibleOfferVersion" in policy &&
		policy.additionalEligibleOfferVersion === IMAGE_PASS_PUBLIC_OFFER.offerVersion;
	return Prisma.sql`
		((g."offerSnapshot"->'allowedSkuKeys') ? ${String(skuKey)}
		 OR (${expanded} AND (
			g."offerSnapshot" @> ${JSON.stringify(IMAGE_PASS_THREE_OFFER)}::jsonb
			OR (${includeFive} AND g."offerSnapshot" @> ${JSON.stringify(IMAGE_PASS_PUBLIC_OFFER)}::jsonb))
			AND g."offerSnapshot"->'allowedSkuKeys'=${JSON.stringify(IMAGE_PASS_PUBLIC_OFFER.allowedSkuKeys)}::jsonb))
		AND (${!requireModelAccess} OR (
			g."offerSnapshot"->>'offerVersion' IN (${IMAGE_PASS_THREE_OFFER.offerVersion}, ${IMAGE_PASS_PUBLIC_OFFER.offerVersion})
			AND g."offerSnapshot"->>'subscriptionPolicy'='not-required'))`;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}
