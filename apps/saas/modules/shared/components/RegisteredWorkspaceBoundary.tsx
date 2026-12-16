import { sessionQueryKey } from "@auth/lib/api";
import { getOrganizationList, getSession } from "@auth/lib/server";
import { creditAccountQueryKey } from "@media/lib/credit-account-query";
import { getEditorAccount } from "@media/lib/editor-account.server";
import { jobHistoryKey } from "@media/lib/job-status";
import { organizationListQueryKey } from "@organizations/lib/api";
import { listPurchases } from "@payments/lib/server";
import { config as authConfig } from "@repo/auth/config";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import { config as paymentsConfig } from "@repo/payments/config";
import { DeferredRegisteredWorkspaceProviders as RegisteredWorkspaceProviders } from "@shared/components/DeferredRegisteredWorkspaceProviders";
import { orpc } from "@shared/lib/orpc-query-utils";
import { getServerQueryClient } from "@shared/lib/server";
import { dehydrate, HydrationBoundary } from "@tanstack/react-query";
import { getMessages } from "next-intl/server";
import { redirect } from "next/navigation";
import type { PropsWithChildren } from "react";

import { videoAvailabilityQueryKey } from "../../video-v1/api";

export async function RegisteredWorkspaceBoundary({
	children,
	imageEditor = false,
	withSidebar = true,
}: PropsWithChildren<{ imageEditor?: boolean; withSidebar?: boolean }>) {
	const session = await getSession();

	if (!session) {
		redirect("/login");
	}
	if (isAnonymousUser(session.user)) {
		redirect("/try");
	}

	const queryClient = getServerQueryClient();

	queryClient.setQueryData(sessionQueryKey, session);
	const [
		{
			imagePass,
			media,
			checkoutReturn,
			creditPackCheckoutReturn,
			settings,
			support,
			organizations,
		},
	] = await Promise.all([
		getMessages(),
		!imageEditor && authConfig.organizations.enable
			? queryClient.prefetchQuery({
					queryKey: organizationListQueryKey,
					queryFn: getOrganizationList,
				})
			: undefined,
		imageEditor
			? getEditorAccount(withSidebar).then((snapshot) => {
					if (!snapshot) return;
					if (!snapshot.needsLoginBonus)
						queryClient.setQueryData(creditAccountQueryKey(session.user.id), snapshot.account);
					if (snapshot.videoAvailability)
						queryClient.setQueryData(
							videoAvailabilityQueryKey(session.user.id),
							snapshot.videoAvailability,
						);
					const navigation = snapshot.navigation;
					if (!navigation) return;
					if (navigation.hasJobs === false)
						queryClient.setQueryData(jobHistoryKey(session.user.id, { recent: true }), {
							pages: [{ items: [], nextCursor: null }],
							pageParams: [undefined],
						});
					queryClient.setQueryData(orpc.notifications.unreadCount.queryKey({ input: {} }), {
						count: navigation.unread,
					});
					if (!navigation.hasPurchases && paymentsConfig.billingAttachedTo === "user")
						queryClient.setQueryData(orpc.payments.listPurchases.queryKey({ input: {} }), []);
				})
			: paymentsConfig.billingAttachedTo === "user"
				? queryClient.prefetchQuery({
						queryKey: orpc.payments.listPurchases.queryKey({ input: {} }),
						queryFn: () => listPurchases(),
					})
				: undefined,
	]);
	return (
		<HydrationBoundary state={dehydrate(queryClient)}>
			{/* Full payment/library copy is serialized only after the registered-user boundary. */}
			<RegisteredWorkspaceProviders
				imagePassMessages={imagePass}
				mediaMessages={media}
				checkoutReturnMessages={checkoutReturn}
				creditPackCheckoutReturnMessages={creditPackCheckoutReturn}
				settingsMessages={settings}
				supportMessages={support}
				organizationMessages={organizations}
			>
				{children}
			</RegisteredWorkspaceProviders>
		</HydrationBoundary>
	);
}
