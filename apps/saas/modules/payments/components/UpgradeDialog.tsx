"use client";

import { useSessionQuery } from "@auth/lib/api";
import { PUBLIC_CREDIT_PACKS } from "@repo/config/client";
import { createPurchasesHelper } from "@repo/payments/lib/helper";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@repo/ui/components/dialog";
import { orpc } from "@shared/lib/orpc-query-utils";
import { useQuery } from "@tanstack/react-query";
import { CheckIcon, CrownIcon, LockKeyholeIcon } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import Link from "next/link";
import { useRef, useState } from "react";

import { usePaymentAction } from "../hooks/use-payment-action";
import { trackPricingSelection } from "../lib/conversion";
import { sharedPackBonus } from "../lib/plan-benefits";
import type { UpgradeSelection } from "../lib/upgrade-selection";
import { DailyCheckInCard } from "./DailyCheckInCard";
import { PricingTable } from "./PricingTable";
import { PublicPricingPlans } from "./PublicPricingPlans";

export function UpgradeDialog({
	selection,
	onClose,
}: {
	selection: UpgradeSelection;
	onClose: () => void;
}) {
	const t = useTranslations();
	const locale = useLocale();
	const payment = usePaymentAction();
	const title = useRef<HTMLHeadingElement>(null);
	const [view, setView] = useState(selection.view ?? "plans");
	const [reviewStarter, setReviewStarter] = useState(
		selection.planId === "starter" && selection.interval === "month",
	);
	// Mount only the requested tab. After switching, retain both checkout
	// attempts so returning to a failed payment keeps its original key.
	const [visitedBoth, setVisitedBoth] = useState(false);
	const session = useSessionQuery();
	const user = session.data?.user;
	const registered = Boolean(user && user.isAnonymous !== true);
	const purchases = useQuery({
		...orpc.payments.listPurchases.queryOptions({ input: {} }),
		enabled: registered && view === "plans",
	});
	const { activePlan, activeSubscriptions, hasBlockingSubscription } = createPurchasesHelper(
		purchases.data ?? [],
	);
	const reviewing = view === "plans" && reviewStarter && !hasBlockingSubscription;
	const benefits =
		view === "plans"
			? [
					t("pricing.allImageModels"),
					t("pricing.benefits.video"),
					t("pricing.benefits.watermark"),
					t("pricing.editHistory"),
					...(sharedPackBonus ? [t("pricing.benefits.bonus", { percent: sharedPackBonus })] : []),
				]
			: [
					t("pricing.allImageModels"),
					t("pricing.benefits.video"),
					t("pricing.privateAssets"),
					...(sharedPackBonus ? [t("pricing.subscriberBonus", { percent: sharedPackBonus })] : []),
				];
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !payment.action) onClose();
			}}
		>
			<DialogContent
				initialFocus={reviewing ? title : undefined}
				data-starter-review={reviewing ? "" : undefined}
				className="studio-theme studio-upgrade-dialog border-white/15 p-0 shadow-2xl overflow-hidden bg-[#17121e] text-[#f6f2fb]"
				overlayProps={{ className: "bg-black/70 backdrop-blur-sm" }}
				closeDisabled={Boolean(payment.action)}
				closeLabel={t("studio.closePanel")}
			>
				<div className="min-w-0 min-h-0 md:grid-cols-[0.8fr_1.2fr] grid h-full">
					<aside className="border-white/10 p-8 md:block hidden overflow-y-auto border-r bg-[radial-gradient(ellipse_at_top_left,#b79cff20,transparent_70%)]">
						<CrownIcon className="mb-5 size-9 text-[#b79cff]" aria-hidden />
						<h3 className="text-2xl font-semibold tracking-tight">
							{t(view === "plans" ? "pricing.upgrade.benefitsTitle" : "pricing.creditPacks")}
						</h3>
						<ul className="mt-5 gap-3 text-sm leading-5 grid text-[#cfc3dc]">
							{benefits.map((benefit) => (
								<li key={benefit} className="gap-3 flex">
									<CheckIcon className="mt-1 size-4 shrink-0 text-[#b79cff]" aria-hidden />
									<span>{benefit}</span>
								</li>
							))}
						</ul>
						<p className="mt-5 border-white/10 pt-4 text-sm leading-5 border-t text-[#a99cb5]">
							{view === "plans"
								? t("pricing.creditExpiry")
								: t("pricing.creditPackValidity", { months: PUBLIC_CREDIT_PACKS[0].expiryMonths })}
						</p>
						<div className="mt-5 gap-2 text-xs flex items-center text-[#c8b5f8]">
							<LockKeyholeIcon className="size-4" aria-hidden />
							{t("pricing.upgrade.secureHint")}
						</div>
					</aside>
					<div className="studio-upgrade-main min-w-0 min-h-0 p-5 pt-8 sm:p-8 flex flex-col">
						<DialogTitle
							ref={title}
							className="pr-8 text-xl sm:text-2xl leading-tight shrink-0 outline-none"
							tabIndex={-1}
						>
							{t(reviewing ? "pricing.upgrade.reviewStarter" : "pricing.upgrade.title")}
						</DialogTitle>
						<DialogDescription className="studio-upgrade-description mt-2 leading-6 shrink-0 text-[#b8adbf]">
							{t(reviewing ? "pricing.upgrade.secureHint" : "pricing.upgrade.description")}
						</DialogDescription>
						<fieldset
							hidden={reviewing}
							className="my-3 gap-4 border-white/10 flex shrink-0 border-b"
							aria-label={t("pricing.upgrade.purchaseType")}
						>
							{(["plans", "credit-packs"] as const).map((tab) => (
								<button
									type="button"
									key={tab}
									aria-pressed={view === tab}
									disabled={Boolean(payment.action)}
									onClick={() => {
										if (tab === view || payment.action) return;
										if (tab === "credit-packs") trackPricingSelection("credit-packs");
										setVisitedBoth(true);
										setView(tab);
									}}
									className={`min-h-11 pb-2 text-sm font-semibold border-b-2 transition disabled:cursor-wait ${view === tab ? "border-[#b79cff] text-[#d8c9ff]" : "border-transparent text-[#a99cb5]"}`}
								>
									{t(tab === "plans" ? "pricing.upgrade.plans" : "pricing.creditPacks")}
								</button>
							))}
						</fieldset>
						<div
							hidden={view !== "credit-packs"}
							className="studio-upgrade-packs min-h-0 overflow-y-auto overscroll-contain"
						>
							{view === "credit-packs" && registered && user && (
								<div className="mb-4">
									<DailyCheckInCard compact key={user.id} ownerId={user.id} />
								</div>
							)}
							{(view === "credit-packs" || visitedBoth) && (
								<PublicPricingPlans
									locale={locale}
									initialView="credit-packs"
									hideViewToggle
									active={view === "credit-packs"}
								/>
							)}
						</div>
						<div hidden={view !== "plans"} className="studio-upgrade-plans min-h-0 flex-1">
							{(session.isError || (registered && purchases.isError)) && (
								<p role="alert" className="mb-3 text-sm text-destructive">
									{t("pricing.checkoutUnavailable")}
								</p>
							)}
							{(view === "plans" || visitedBoth) && (
								<PricingTable
									compact
									reviewStarter={reviewing}
									onReviewStarter={setReviewStarter}
									active={view === "plans"}
									initialSelection={selection}
									userId={registered ? user?.id : undefined}
									activePlanId={activePlan?.id}
									subscriptionBlocked={hasBlockingSubscription}
									subscriptionBlockers={activeSubscriptions}
									accountLoading={
										session.isPending ||
										session.isError ||
										(registered && (purchases.isPending || purchases.isError))
									}
								/>
							)}
							{hasBlockingSubscription && (
								<Link
									className="mt-5 min-h-11 px-5 text-sm font-semibold text-white inline-flex items-center rounded-xl bg-[#8065f5]"
									href="/settings/billing?full=true"
									prefetch={false}
									onClick={onClose}
								>
									{t("studio.panels.billing")}
								</Link>
							)}
						</div>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
