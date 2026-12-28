"use client";

import {
	getPlanEntitlement,
	PAID_PLAN_IDS,
	PUBLIC_CREDIT_PACKS,
	type PaidPlanId,
} from "@repo/config/client";
import { useGrowthExperiment } from "@shared/hooks/use-growth-experiment";
import {
	ArrowRightIcon,
	CalendarClockIcon,
	CoinsIcon,
	CropIcon,
	CrownIcon,
	HistoryIcon,
	Layers3Icon,
	Loader2Icon,
	LockKeyholeIcon,
	SparklesIcon,
	StarIcon,
} from "lucide-react";
import { useTranslations } from "next-intl";
import dynamic from "next/dynamic";
import Link from "next/link";
import { type ReactNode, useEffect, useState } from "react";

import { usePaymentAction } from "../hooks/use-payment-action";
import { usePricingExposure } from "../hooks/use-pricing-exposure";
import { useStarterExposure } from "../hooks/use-starter-exposure";
import {
	calculateAnnualBillingPrice,
	calculateAnnualPlanPricing,
	hasCompleteAnnualBilling,
} from "../lib/annual-plan-pricing";
import { trackPricingSelection, trackStarterClick } from "../lib/conversion";
import { takeCreditPackSelection, type CreditPackSelection } from "../lib/credit-pack-selection";
import { sharedPackBonus, type PlanVideoGroup } from "../lib/plan-benefits";
import { upgradeHref } from "../lib/upgrade-selection";
import { PlanBenefits } from "./PlanBenefits";
import { useUpgrade } from "./upgrade-context";

import styles from "./pricing.module.css";

const CreditPackPaymentOptions = dynamic(
	() => import("./CreditPackCheckoutActions").then((module) => module.CreditPackPaymentOptions),
	{ loading: () => <CreditPackCheckoutLoading /> },
);
const CreditPackCheckoutActions = dynamic(
	() => import("./CreditPackCheckoutActions").then((module) => module.CreditPackCheckoutActions),
	{ loading: () => <CreditPackCheckoutLoading compact /> },
);

function preloadCreditPackCheckout() {
	return import("./CreditPackCheckoutActions").then(() => undefined).catch(() => undefined);
}

type PricingView = "month" | "year" | "credit-packs";

export function PublicPricingPlans({
	className,
	headingLevel = 2,
	locale,
	initialView,
	initialPack,
	videoCatalog,
	starterEntry = "pricing_page",
	hideViewToggle = false,
	active = true,
}: {
	className?: string;
	headingLevel?: 2 | 3;
	locale: string;
	initialView?: PricingView;
	initialPack?: CreditPackSelection;
	videoCatalog?: readonly PlanVideoGroup[];
	starterEntry?: "homepage_pricing" | "create_pricing" | "pricing_page";
	hideViewToggle?: boolean;
	active?: boolean;
}) {
	const t = useTranslations();
	// HTML arrives before the click handlers on the editor pages. Checkout links still
	// work through their href, but preview controls need the mounted client.
	const [interactive, setInteractive] = useState(false);
	const [restoredPack, setRestoredPack] = useState(initialPack);
	const [selectedView, setSelectedView] = useState<PricingView | undefined>(
		initialPack ? "credit-packs" : initialView,
	);
	const [previewPlan, setPreviewPlan] = useState<PaidPlanId>();
	const [earlyChoice, setEarlyChoice] = useState(false);
	const experiment = useGrowthExperiment(
		"pricing-default-v1",
		!initialView && !restoredPack && !hideViewToggle && !earlyChoice,
	);
	const view = selectedView ?? (experiment.variant === "monthly" ? "month" : "year");
	const setView = (next: PricingView) => {
		if (next !== view) trackPricingSelection(next);
		if (!experiment.variant) setEarlyChoice(true);
		setSelectedView(next);
	};
	const [creditPacksOpened, setCreditPacksOpened] = useState(selectedView === "credit-packs");
	useEffect(() => {
		setInteractive(true);
		if (initialPack || hideViewToggle) return;
		const restore = () => {
			const selection = takeCreditPackSelection();
			if (!selection) return;
			setRestoredPack(selection);
			setEarlyChoice(true);
			setSelectedView("credit-packs");
			setCreditPacksOpened(true);
		};
		restore();
		window.addEventListener("pageshow", restore);
		window.addEventListener("popstate", restore);
		return () => {
			window.removeEventListener("pageshow", restore);
			window.removeEventListener("popstate", restore);
		};
	}, [initialPack, hideViewToggle]);
	const pricingExposure = usePricingExposure(active && !hideViewToggle);
	const openUpgrade = useUpgrade();
	const payment = usePaymentAction();
	const exposure = useStarterExposure(starterEntry, active && !payment.action);
	const starter = getPlanEntitlement("starter");
	const monthlyStarter = starter.prices.find((price) => price.interval === "month");
	const PlanHeading = headingLevel === 2 ? "h2" : "h3";
	const plans = PAID_PLAN_IDS.map((planId) => ({
		planId,
		entitlement: getPlanEntitlement(planId),
	}));
	// The yearly savings badge applies only to plans offered at that cadence.
	const annualPlans = plans.filter(({ entitlement }) =>
		entitlement.prices.some((price) => price.interval === "year"),
	);
	const visiblePlans = view === "month" ? plans : annualPlans;
	const billablePriceSets = annualPlans.map(({ entitlement }) => entitlement.prices);
	const annualPricings = annualPlans
		.map(({ entitlement }) => calculateAnnualPlanPricing(entitlement.prices))
		.filter((pricing) => pricing !== null);
	const hasAnnualPricing = hasCompleteAnnualBilling(billablePriceSets);
	const firstAnnualPricing = annualPricings[0];
	const sharedSavingsPercent =
		hasAnnualPricing &&
		annualPricings.length === annualPlans.length &&
		firstAnnualPricing &&
		annualPricings.every((pricing) => pricing.savingsPercent === firstAnnualPricing.savingsPercent)
			? firstAnnualPricing.savingsPercent
			: null;
	const showingCreditPacks = view === "credit-packs";
	const subscriptionId = `${hideViewToggle ? "upgrade" : "public"}-subscription-pricing`;
	const cards = visiblePlans.flatMap(({ entitlement, planId }) => {
		const monthlyPrice = entitlement.prices.find((price) => price.interval === "month");
		const annualBilling = calculateAnnualBillingPrice(entitlement.prices);
		if (!monthlyPrice || (view === "year" && !annualBilling)) return [];
		const annualPricing = calculateAnnualPlanPricing(entitlement.prices);
		const showAnnualPrice = view === "year" && annualBilling !== null;
		const recommended = planId === "ultimate";
		const displayAmount = showAnnualPrice ? annualBilling.monthlyEquivalent : monthlyPrice.amount;
		const displayCurrency = showAnnualPrice ? annualBilling.currency : monthlyPrice.currency;
		const name = t(`pricing.products.${planId}.title`);

		return [
			{
				planId,
				name,
				monthlyPrice,
				showAnnualPrice,
				annualBilling,
				annualPricing,
				recommended,
				displayPrice: formatCurrency(locale, displayAmount, displayCurrency),
			},
		];
	});
	const activePreview =
		cards.find(({ planId }) => planId === previewPlan)?.planId ?? cards[0]?.planId;
	const creditPackId = `${hideViewToggle ? "upgrade" : "public"}-credit-pack-pricing`;
	const packs = restoredPack
		? [...PUBLIC_CREDIT_PACKS].sort(
				(a, b) =>
					Number(b.packKey === restoredPack.packKey) - Number(a.packKey === restoredPack.packKey),
			)
		: PUBLIC_CREDIT_PACKS;
	// Keep prices and terms in the initial HTML. Decorative pack icons only
	// need to render once the visitor opens this tab.
	const creditPackCards = (
		<div className={`credit-pack-grid ${styles.packGrid}`}>
			{packs.map((pack) => (
				<article
					key={pack.packKey}
					data-pack-key={pack.packKey}
					data-test="public-credit-pack"
					data-restored-pack={pack.packKey === restoredPack?.packKey ? "true" : undefined}
					className={styles.pack}
				>
					{pack.packKey === restoredPack?.packKey && (
						<p className="mb-2 text-sm font-semibold text-violet-200">
							{t("pricing.creditPackReview")}
						</p>
					)}
					<div className="gap-2 text-white flex items-center">
						{creditPacksOpened && (
							<span className="size-8 inline-flex items-center justify-center rounded-xl border border-[#b79cff]/20 bg-[#b79cff]/10">
								<CoinsIcon className="size-4 text-[#c7b8ff]" aria-hidden="true" />
							</span>
						)}
						<PlanHeading className="text-lg font-semibold tracking-[-0.025em]">
							{t("pricing.creditPackTitle", {
								credits: formatNumber(locale, pack.baseCredits),
							})}
						</PlanHeading>
					</div>
					<p className={styles.price}>
						<strong>{formatCurrency(locale, pack.price.amount, pack.price.currency)}</strong>
						<span>{t("pricing.oneTime")}</span>
					</p>
					<p className={styles.packTotal}>
						{t("pricing.subscriberReceives", {
							credits: formatNumber(locale, pack.subscriberCredits),
						})}
					</p>
					<ul className="space-y-3 text-sm leading-5 text-[#d8cfdd]">
						<li className="gap-2.5 flex items-start">
							{creditPacksOpened && (
								<Layers3Icon className="mt-0.5 size-4 shrink-0 text-[#bcaaff]" aria-hidden="true" />
							)}
							{t("pricing.baseCredits", {
								credits: formatNumber(locale, pack.baseCredits),
							})}
						</li>
						<li className="gap-2.5 flex items-start">
							{creditPacksOpened && (
								<SparklesIcon
									className="mt-0.5 size-4 shrink-0 text-[#bcaaff]"
									aria-hidden="true"
								/>
							)}
							{t("pricing.subscriberBonusAmount", {
								credits: formatNumber(locale, pack.subscriberCredits - pack.baseCredits),
							})}
						</li>
						<li className="gap-2.5 flex items-start">
							{creditPacksOpened && (
								<CalendarClockIcon
									className="mt-0.5 size-4 shrink-0 text-[#bcaaff]"
									aria-hidden="true"
								/>
							)}
							{t("pricing.creditPackValidity", { months: pack.expiryMonths })}
						</li>
					</ul>
					{creditPacksOpened && (
						<CreditPackCheckoutActions packKey={pack.packKey} locale={locale} />
					)}
				</article>
			))}
		</div>
	);

	return (
		<div ref={experiment.exposureRef} className={className} data-test="public-pricing-plans">
			<div className={styles.pricing} data-embedded={hideViewToggle || undefined}>
				<div className={styles.viewSwitch} hidden={hideViewToggle}>
					<fieldset
						ref={pricingExposure}
						disabled={Boolean(payment.action)}
						className={styles.tabs}
					>
						<legend className="sr-only">
							{t("pricing.monthly")}, {t("pricing.yearly")}, {t("pricing.creditPacks")}
						</legend>
						<PricingViewButton
							disabled={!interactive}
							active={view === "month"}
							onClick={() => setView("month")}
							dataTest="public-pricing-interval-month"
							controls={subscriptionId}
						>
							{t("pricing.monthly")}
						</PricingViewButton>
						<PricingViewButton
							disabled={!interactive}
							active={view === "year"}
							onClick={() => setView("year")}
							dataTest="public-pricing-interval-year"
							controls={subscriptionId}
						>
							{t("pricing.yearly")}
							{sharedSavingsPercent !== null && (
								<span className={styles.discount}>-{sharedSavingsPercent}%</span>
							)}
						</PricingViewButton>
						<PricingViewButton
							disabled={!interactive}
							active={showingCreditPacks}
							onClick={() => {
								setCreditPacksOpened(true);
								setView("credit-packs");
							}}
							onMouseEnter={preloadCreditPackCheckout}
							onFocus={preloadCreditPackCheckout}
							dataTest="public-pricing-credit-packs-tab"
							controls={creditPackId}
						>
							{t("pricing.creditPacks")}
						</PricingViewButton>
					</fieldset>
				</div>

				{!showingCreditPacks && (
					<fieldset
						className={styles.planPicker}
						disabled={!interactive || Boolean(payment.action)}
						data-test="plan-preview-picker"
					>
						<legend className="sr-only">{t("pricing.upgrade.comparePlans")}</legend>
						{cards.map(({ planId, name, displayPrice }) => (
							<button
								key={planId}
								type="button"
								aria-pressed={planId === activePreview}
								aria-controls={`${subscriptionId}-${planId}`}
								aria-label={`${name} · ${displayPrice} / ${t("pricing.month", { count: 1 })}`}
								onClick={() => {
									setPreviewPlan(planId);
									setView(view);
								}}
							>
								<span>{name}</span>
								<strong>{displayPrice}</strong>
							</button>
						))}
					</fieldset>
				)}
				<div
					id={subscriptionId}
					hidden={showingCreditPacks}
					className={styles.planGrid}
					data-billing={view}
				>
					{cards.map(
						({
							planId,
							name,
							monthlyPrice,
							showAnnualPrice,
							annualBilling,
							annualPricing,
							recommended,
							displayPrice,
						}) => {
							return (
								<article
									key={planId}
									id={`${subscriptionId}-${planId}`}
									data-preview={activePreview === planId || undefined}
									data-plan-id={planId}
									data-recommended={recommended ? "true" : undefined}
									data-test="public-pricing-plan"
									className={styles.plan}
								>
									{recommended && (
										<span className={styles.recommended}>
											<StarIcon size={11} fill="currentColor" aria-hidden />
											{t("pricing.recommended")}
										</span>
									)}
									<div className={styles.planName}>
										<PlanHeading>{name}</PlanHeading>
										{showAnnualPrice && annualPricing && (
											<span className={styles.discount}>-{annualPricing.savingsPercent}%</span>
										)}
									</div>
									<p className={styles.price}>
										{showAnnualPrice && annualPricing && (
											<del aria-hidden="true">
												{formatCurrency(locale, monthlyPrice.amount, monthlyPrice.currency)}
											</del>
										)}
										<strong data-test={`public-pricing-${planId}-price`}>{displayPrice}</strong>
										<span>/{t("pricing.month", { count: 1 })}</span>
									</p>
									{showAnnualPrice && annualBilling ? (
										<p
											className={styles.billing}
											data-test={`public-pricing-${planId}-annual-summary`}
										>
											<span>
												{t("pricing.annualTotal", {
													total: formatCurrency(
														locale,
														annualBilling.total,
														annualBilling.currency,
													),
												})}
											</span>{" "}
											{annualPricing &&
												t("pricing.annualSummary", {
													savings: formatCurrency(
														locale,
														annualPricing.savings,
														annualPricing.currency,
													),
													percent: annualPricing.savingsPercent,
												})}
										</p>
									) : (
										<p className={styles.billing}>{t("pricing.benefits.billedMonthly")}</p>
									)}
									<Link
										ref={planId === "starter" ? exposure : undefined}
										prefetch={false}
										href={upgradeHref(
											{ planId, interval: showAnnualPrice ? "year" : "month" },
											locale,
										)}
										aria-disabled={Boolean(payment.action)}
										onClick={(event) => {
											if (payment.action) {
												event.preventDefault();
												return;
											}
											if (planId === "starter" && view === "month")
												trackStarterClick(starterEntry, event.currentTarget);
											else trackPricingSelection("plan", planId);
											experiment.trackClick();
											setView(view);
											if (
												openUpgrade &&
												!event.metaKey &&
												!event.ctrlKey &&
												!event.shiftKey &&
												!event.altKey
											) {
												event.preventDefault();
												openUpgrade({ planId, interval: showAnnualPrice ? "year" : "month" });
											}
										}}
										className={styles.select}
									>
										{t("pricing.upgrade.selectPlan", { plan: name })}
									</Link>
									<PlanBenefits
										disabled={!interactive || Boolean(payment.action)}
										planId={planId}
										yearly={showAnnualPrice}
										videoCatalog={videoCatalog}
									/>
								</article>
							);
						},
					)}
				</div>
				{view === "year" && monthlyStarter && (
					<a
						ref={exposure}
						data-test="starter-monthly-shortcut"
						href={upgradeHref({ planId: "starter", interval: "month" }, locale)}
						aria-disabled={Boolean(payment.action)}
						onClick={(event) => {
							if (payment.action) {
								event.preventDefault();
								return;
							}
							trackStarterClick(starterEntry, event.currentTarget);
							experiment.trackClick();
							if (
								openUpgrade &&
								!event.metaKey &&
								!event.ctrlKey &&
								!event.shiftKey &&
								!event.altKey
							) {
								event.preventDefault();
								openUpgrade({ planId: "starter", interval: "month" });
							}
						}}
						className={styles.shortcut}
					>
						<span>
							{t("pricing.upgrade.monthlyAlternative", { credits: starter.monthlyCredits })}
						</span>
						<strong className={styles.shortcutLink}>
							{t("pricing.products.starter.title")} ·{" "}
							{formatCurrency(locale, monthlyStarter.amount, monthlyStarter.currency)}/
							{t("pricing.month", { count: 1 })}
							<ArrowRightIcon className="size-4" aria-hidden />
						</strong>
					</a>
				)}
				<div
					id={creditPackId}
					data-test="public-pricing-credit-packs"
					hidden={!showingCreditPacks}
					className={styles.packs}
				>
					{sharedPackBonus && (
						<div className={styles.packNote}>
							{creditPacksOpened && (
								<CrownIcon className="size-5 shrink-0 text-[#c7b8ff]" aria-hidden="true" />
							)}
							{t("pricing.subscriberBonus", {
								percent: sharedPackBonus,
							})}
						</div>
					)}
					<p className={styles.packAccess}>{t("pricing.benefits.packAccess")}</p>
					{creditPacksOpened ? (
						<CreditPackPaymentOptions
							active={active && showingCreditPacks}
							initialPack={restoredPack}
						>
							{creditPackCards}
						</CreditPackPaymentOptions>
					) : (
						creditPackCards
					)}
				</div>
			</div>
			{!showingCreditPacks && (
				<div className={styles.shared}>
					<ul>
						<li>
							<LockKeyholeIcon size={16} aria-hidden />
							{t("pricing.privateAssets")}
						</li>
						<li>
							<HistoryIcon size={16} aria-hidden />
							{t("pricing.editHistory")}
						</li>
						<li>
							<CropIcon size={16} aria-hidden />
							{t("pricing.aspectRatios")}
						</li>
					</ul>
					<p>{t("pricing.creditExpiry")}</p>
				</div>
			)}
		</div>
	);
}

function CreditPackCheckoutLoading({ compact = false }: { compact?: boolean }) {
	const t = useTranslations();
	return (
		<output
			data-test="credit-pack-checkout-loading"
			aria-live="polite"
			className={`gap-2 text-sm flex items-center justify-center text-[#b8adbf] ${
				compact ? "min-h-11 mt-auto" : "min-h-[30rem]"
			}`}
		>
			<Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
			{t("pricing.paymentOptionsLoading")}
		</output>
	);
}

function PricingViewButton({
	disabled,
	active,
	children,
	controls,
	dataTest,
	onClick,
	onMouseEnter,
	onFocus,
}: {
	disabled: boolean;
	active: boolean;
	children: ReactNode;
	controls: string;
	dataTest: string;
	onClick: () => void;
	onMouseEnter?: () => void;
	onFocus?: () => void;
}) {
	return (
		<button
			type="button"
			disabled={disabled}
			aria-controls={controls}
			aria-pressed={active}
			data-test={dataTest}
			onClick={onClick}
			onMouseEnter={onMouseEnter}
			onFocus={onFocus}
			className={styles.tab}
		>
			{children}
		</button>
	);
}

function formatCurrency(locale: string, amount: number, currency: string): string {
	const hasFraction = !Number.isInteger(amount);
	return new Intl.NumberFormat(locale, {
		style: "currency",
		currency,
		minimumFractionDigits: hasFraction ? 2 : 0,
		maximumFractionDigits: hasFraction ? 2 : 0,
	}).format(amount);
}

function formatNumber(locale: string, value: number): string {
	return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value);
}
