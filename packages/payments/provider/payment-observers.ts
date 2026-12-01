import {
	getCommittedPaymentData,
	getSubscriptionPaymentCheckout,
	hasPvuvAnalyticsConsent,
	stripeMinorToMicros,
	type PaymentBotReference,
	type PaymentSubscriptionOwner,
	type Prisma,
} from "@repo/database";
import { logger } from "@repo/logs";
import { notifyAdminPaymentSuccess } from "@repo/notifications/admin-bots";
import { pvuvReportingEnabled, reportPvuvEvent } from "@repo/utils/lib/pvuv-server";

import type { StripePaidInvoiceFact } from "./stripe/normalization";

async function sendPurchase(
	paid: {
		userId: string | null;
		amountMicros: string;
		currency: string;
		eventKey: string;
		paidAt: string;
	},
	client: Prisma.TransactionClient,
) {
	if (!paid.userId) return;
	const micros = Number(paid.amountMicros);
	if (!Number.isSafeInteger(micros) || micros <= 0 || !/^[A-Z]{3}$/.test(paid.currency)) return;
	if (!(await hasPvuvAnalyticsConsent(paid.userId, new Date(), client))) return;
	await reportPvuvEvent({
		name: "purchase",
		userId: paid.userId,
		key: paid.eventKey,
		timestamp: Date.parse(paid.paidAt),
		revenue: micros / 1_000_000,
		currency: paid.currency,
	});
}

async function reportPurchase(ref: PaymentBotReference, client: Prisma.TransactionClient) {
	if (!pvuvReportingEnabled()) return;
	const paid = await getCommittedPaymentData(ref, client);
	if (paid && (paid.providerEnvironment === "live" || paid.providerEnvironment === "prod"))
		await sendPurchase(paid, client);
}

/** A verified Stripe API invoice can win the same settlement race as the webhook. */
export async function observeReconciledStripePayment(
	owner: PaymentSubscriptionOwner,
	fact: StripePaidInvoiceFact,
	client: Prisma.TransactionClient,
) {
	if (!pvuvReportingEnabled() || !fact.reconciledLivePaidAt) return;
	try {
		const userId =
			owner.ownerType === "USER"
				? owner.ownerId
				: ((await getSubscriptionPaymentCheckout(owner, client))?.submittedByUserId ?? null);
		await sendPurchase(
			{
				userId,
				eventKey: `payment:stripe:live:${fact.providerInvoicePaymentId}`,
				amountMicros: stripeMinorToMicros(fact.amountPaid, fact.currency).toString(),
				currency: fact.currency,
				paidAt: fact.reconciledLivePaidAt.toISOString(),
			},
			client,
		);
	} catch {
		logger.warn("PVUV reconciled purchase observation unavailable");
	}
}
/** Called only by the winner after its settlement transaction has committed. */
export async function observeCommittedPayment(
	ref: PaymentBotReference,
	client: Prisma.TransactionClient,
) {
	await Promise.all([
		notifyAdminPaymentSuccess(ref).catch(() =>
			logger.warn({ paymentEventId: ref.paymentEventId }, "Admin payment notification failed"),
		),
		reportPurchase(ref, client).catch(() => logger.warn("PVUV purchase observation unavailable")),
	]);
}
