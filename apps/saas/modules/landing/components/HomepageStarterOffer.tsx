"use client";

import { useSessionQuery } from "@auth/lib/api";
import { useUpgrade } from "@payments/components/upgrade-context";
import { trackStarterClick } from "@payments/lib/conversion";
import { createPurchasesHelper } from "@repo/payments/lib/helper";
import { orpc } from "@shared/lib/orpc-query-utils";
import { useQuery } from "@tanstack/react-query";
import { ArrowRightIcon, CoinsIcon } from "lucide-react";

import type { HomepageShowcaseCopy } from "../lib/homepage-showcase";
import type { ShowcaseDialogElement } from "../lib/homepage-showcase-browser";

export function HomepageStarterOffer({ offer }: { offer: HomepageShowcaseCopy["starter"] }) {
	const openUpgrade = useUpgrade();
	const session = useSessionQuery();
	const user = session.data?.user;
	const owner = user && !user.isAnonymous ? user.id : null;
	const purchases = useQuery({
		...orpc.payments.listPurchases.queryOptions({ input: {} }),
		enabled: Boolean(owner),
	});
	const pending = useQuery({
		...orpc.payments.getPendingSubscriptionCheckout.queryOptions({ input: {} }),
		queryKey: ["pending-subscription-checkout", owner],
		enabled: Boolean(owner),
	});
	if (!session.isSuccess) return null;
	if (
		owner &&
		(!purchases.isSuccess ||
			!pending.isSuccess ||
			pending.data ||
			createPurchasesHelper(purchases.data).hasBlockingSubscription)
	)
		return null;
	return (
		<a
			className="homepage-starter"
			data-test="homepage-starter"
			href={offer.href}
			onClick={(event) => {
				trackStarterClick("homepage_popup");
				if (!openUpgrade || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
					return;
				const showcase =
					event.currentTarget.closest<ShowcaseDialogElement>("dialog")?.homepageShowcase;
				if (!showcase) return;
				event.preventDefault();
				showcase.close({
					immediate: true,
					restoreFocus: false,
					afterClose: () => openUpgrade({ planId: "starter", interval: "month" }),
				});
			}}
		>
			<CoinsIcon className="homepage-starter-icon" size={23} aria-hidden="true" />
			<span className="homepage-starter-copy">
				<strong>{offer.title}</strong>
				<span>{offer.detail}</span>
			</span>
			<span className="homepage-starter-action">
				{offer.action}
				<ArrowRightIcon size={16} aria-hidden="true" />
			</span>
		</a>
	);
}
