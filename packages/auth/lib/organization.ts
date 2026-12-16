import { getOrganizationWithPurchasesAndMembersCount } from "@repo/database/auth";
import { logger } from "@repo/logs";

export async function updateSeatsInOrganizationSubscription(organizationId: string) {
	const organization = await getOrganizationWithPurchasesAndMembersCount(organizationId);

	if (!organization?.purchases.length) {
		return;
	}

	const activeSubscription = organization.purchases.find(
		(purchase) => purchase.type === "SUBSCRIPTION",
	);

	if (!activeSubscription?.subscriptionId) {
		return;
	}

	try {
		const { setProviderSubscriptionSeats } = await import("@repo/payments");
		await setProviderSubscriptionSeats(
			activeSubscription.provider,
			activeSubscription.subscriptionId,
			organization.membersCount,
		);
	} catch (error) {
		logger.error("Could not update seats in organization subscription", {
			organizationId,
			error,
		});
	}
}
