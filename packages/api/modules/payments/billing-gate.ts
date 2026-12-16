import { ORPCError } from "@orpc/server";
import { db } from "@repo/database/client";
import { assertLiveBillingDataIsolation } from "@repo/database/media-payment-environment";
import type { PaymentProviderName } from "@repo/payments/types";

// Only new purchases are gated. Webhooks, capture of an existing order,
// cancellation, refunds and reconciliation must keep running while disabled.
export function isNewBillingEnabled(): boolean {
	return process.env.BILLING_ENABLED === "true";
}

export function assertNewBillingEnabled(): void {
	if (!isNewBillingEnabled()) {
		throw new ORPCError("SERVICE_UNAVAILABLE", { message: "BILLING_DISABLED" });
	}
}

export function requiresLiveBillingIsolation(): boolean {
	const paypal = process.env.PAYPAL_ENVIRONMENT;
	const waffo = process.env.WAFFO_ENVIRONMENT;
	if (paypal !== "live" && waffo !== "prod") return false;
	if (paypal === "sandbox" || waffo === "test")
		throw new ORPCError("SERVICE_UNAVAILABLE", { message: "BILLING_ENVIRONMENT_MIXED" });
	return true;
}

export async function assertBillingEnvironmentReady(): Promise<void> {
	if (!requiresLiveBillingIsolation()) return;
	try {
		await assertLiveBillingDataIsolation(db);
	} catch {
		throw new ORPCError("SERVICE_UNAVAILABLE", { message: "BILLING_TEST_DATA_ISOLATION_REQUIRED" });
	}
}

export function isBillingPlanEnvironmentCompatible(
	metadata: unknown,
	provider: PaymentProviderName,
): boolean {
	if (provider === "stripe") return true;
	const configured =
		process.env[provider === "paypal" ? "PAYPAL_ENVIRONMENT" : "WAFFO_ENVIRONMENT"];
	const recorded = metadataString(metadata, "providerEnvironment");
	// Legacy sandbox snapshots can still service existing test integrations.
	// Every live snapshot must explicitly belong to that provider environment.
	if (configured === "live" || configured === "prod") return recorded === configured;
	return recorded === null || recorded === configured;
}

export function metadataString(value: unknown, key: string): string | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const candidate = (value as Record<string, unknown>)[key];
	return typeof candidate === "string" ? candidate : null;
}
