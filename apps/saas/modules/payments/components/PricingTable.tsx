"use client";

import { useSessionQuery } from "@auth/lib/api";
import { usePlanData } from "@payments/hooks/plan-data";
import { usePaymentAction } from "@payments/hooks/use-payment-action";
import { useStarterExposure } from "@payments/hooks/use-starter-exposure";
import {
	calculateAnnualBillingPrice,
	calculateAnnualPlanPricing,
} from "@payments/lib/annual-plan-pricing";
import { upgradeHref, type UpgradeSelection } from "@payments/lib/upgrade-selection";
import type { PlanId } from "@payments/types";
import {
	getPlanEntitlement,
	IMAGE_SKU_CREDIT_COSTS,
	isPaidPlanId,
	PAID_PLAN_IDS,
} from "@repo/config/client";
import { config as paymentsConfig } from "@repo/payments/config";
import { cn } from "@repo/ui";
import { Button } from "@repo/ui/components/button";
import { Tabs, TabsList, TabsTrigger } from "@repo/ui/components/tabs";
import { useLocaleCurrency } from "@shared/hooks/locale-currency";
import { useRouter } from "@shared/hooks/router";
import { saasGrowthFunnel } from "@shared/lib/growth-analytics";
import { orpc } from "@shared/lib/orpc-query-utils";
import {
	captureCheckoutTrigger,
	clearCheckoutTrigger,
	getCurrentCheckoutAttribution,
} from "@shared/lib/purchase-attribution";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import {
	ArrowRightIcon,
	BadgePercentIcon,
	CheckIcon,
	ChevronRightIcon,
	StarIcon,
} from "lucide-react";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

import { bindVideoEffectPaymentReturn } from "../../video-effects/lib/payment-return";
import {
	trackCheckoutStage,
	trackPricingSelection,
	trackStarterAction,
	trackStarterClick,
} from "../lib/conversion";
import {
	createCheckoutAttemptController,
	filterSubscriptionCheckoutProviders,
	isSubscriptionCheckoutProvider,
	type CheckoutSelection,
	type SubscriptionCheckoutProvider,
} from "./checkout-attempt";
import { PaymentProviderSelector } from "./PaymentProviderSelector";
import { PendingSubscriptionCheckout } from "./PendingSubscriptionCheckout";
import {
	SubscriptionCheckoutNotice,
	type SubscriptionCheckoutBlocker,
} from "./SubscriptionCheckoutNotice";
import { SubscriptionCompensationBanner } from "./SubscriptionCompensation";

const plans = paymentsConfig.plans;
const starterPlan = getPlanEntitlement("starter");
const monthlyStarter = starterPlan.prices.find((price) => price.interval === "month");

export function PricingTable({
	active = true,
	className,
	userId,
	organizationId,
	activePlanId,
	subscriptionBlocked = false,
	subscriptionBlockers = [],
	compact = false,
	reviewStarter = false,
	onReviewStarter,
	initialSelection,
	accountLoading = false,
}: {
	active?: boolean;
	className?: string;
	userId?: string;
	organizationId?: string;
	activePlanId?: string;
	subscriptionBlocked?: boolean;
	subscriptionBlockers?: SubscriptionCheckoutBlocker[];
	compact?: boolean;
	reviewStarter?: boolean;
	onReviewStarter?: (review: boolean) => void;
	initialSelection?: UpgradeSelection;
	accountLoading?: boolean;
	returnTo?: string;
}) {
	const t = useTranslations();
	const format = useFormatter();
	const router = useRouter();
	const localeCurrency = useLocaleCurrency();
	const locale = useLocale();
	const payment = usePaymentAction();
	const planList = useRef<HTMLDivElement>(null);
	const selectedInput = useRef<HTMLInputElement>(null);
	const loading = payment.action?.key.startsWith("plan:")
		? payment.action.key.split(":")[1]
		: false;
	const [interval, setInterval] = useState<"month" | "year">(initialSelection?.interval ?? "year");
	function chooseInterval(value: "month" | "year") {
		if (payment.action || value === interval) return;
		trackPricingSelection(value);
		setInterval(value);
	}
	const [selectedPlan, setSelectedPlan] = useState<UpgradeSelection["planId"]>(
		initialSelection?.planId ?? "ultimate",
	);
	const [checkoutUnavailable, setCheckoutUnavailable] = useState(false);
	const [checkoutConflict, setCheckoutConflict] = useState<"subscription" | "pending" | null>(null);
	const hasSubscription = subscriptionBlocked || Boolean(activePlanId && activePlanId !== "free");
	const checkoutAttempts = useRef(createCheckoutAttemptController(createGrowthAttemptKey));

	const { planData } = usePlanData();
	const authenticated = Boolean(userId || organizationId);
	const session = useSessionQuery();
	const user = session.data?.user;
	const ownerId = user?.isAnonymous === true ? null : (user?.id ?? userId ?? null);
	const scope = JSON.stringify([
		ownerId,
		organizationId ?? session.data?.session?.activeOrganizationId ?? null,
	]);
	const currentScope = useRef(scope);
	currentScope.current = scope;
	const currentPayment = useRef(payment);
	currentPayment.current = payment;
	const mounted = useRef(true);
	const inflight = useRef<symbol | null>(null);
	const ownedAction = useRef<ReturnType<typeof payment.getSnapshot>>(null);
	const attemptScope = useRef(scope);
	const previousScope = useRef(scope);
	if (attemptScope.current !== scope) {
		attemptScope.current = scope;
		checkoutAttempts.current = createCheckoutAttemptController(createGrowthAttemptKey);
	}
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			const action = currentPayment.current;
			if (inflight.current && ownedAction.current && action.getSnapshot() === ownedAction.current)
				action.release();
			inflight.current = null;
			ownedAction.current = null;
		};
	}, []);
	useEffect(() => {
		if (previousScope.current === scope) return;
		previousScope.current = scope;
		const action = currentPayment.current;
		if (inflight.current && ownedAction.current && action.getSnapshot() === ownedAction.current)
			action.release();
		inflight.current = null;
		ownedAction.current = null;
		setCheckoutUnavailable(false);
		setCheckoutConflict(null);
	}, [scope]);
	useEffect(() => {
		const list = planList.current;
		const card = selectedInput.current?.closest("label");
		if (!compact || !list || !card) return;
		const revealSelection = () => {
			if (!list.clientHeight) return;
			const viewport = list.getBoundingClientRect();
			const selected = card.getBoundingClientRect();
			// The dialog scales during its entrance animation; scrollTop uses unscaled pixels.
			const scale = viewport.height / list.offsetHeight;
			if (selected.bottom > viewport.bottom)
				list.scrollTop += (selected.bottom - viewport.bottom) / scale;
			else if (selected.top < viewport.top) list.scrollTop -= (viewport.top - selected.top) / scale;
		};
		revealSelection();
		const resize = new ResizeObserver(revealSelection);
		resize.observe(list);
		resize.observe(card);
		return () => resize.disconnect();
	}, [compact, selectedPlan, interval, hasSubscription, reviewStarter]);
	const pending = useQuery({
		...orpc.payments.getPendingSubscriptionCheckout.queryOptions({ input: {} }),
		queryKey: ["pending-subscription-checkout", ownerId],
		enabled: active && authenticated && Boolean(ownerId) && !hasSubscription,
	});
	const hasPendingCheckout = authenticated && Boolean(pending.data);
	const exposure = useStarterExposure(
		"plan_picker",
		active && !hasPendingCheckout && !reviewStarter && !payment.action,
	);
	const focusChoice = useRef(false);
	const compare = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (!focusChoice.current) return;
		focusChoice.current = false;
		const next = reviewStarter ? compare.current : selectedInput.current;
		next?.focus({ preventScroll: true });
	}, [reviewStarter]);
	const previousPendingId = useRef<string | null>(null);
	useEffect(() => {
		if (pending.data) previousPendingId.current = pending.data.id;
		else if (pending.data === null && previousPendingId.current) {
			// A closed attempt must not donate its idempotency key to a new checkout.
			previousPendingId.current = null;
			checkoutAttempts.current = createCheckoutAttemptController(createGrowthAttemptKey);
			setCheckoutConflict(null);
		}
	}, [pending.data]);
	const checkoutBlocked =
		accountLoading ||
		Boolean(payment.action) ||
		checkoutConflict === "subscription" ||
		(authenticated && (pending.isPending || pending.isError || Boolean(pending.data)));

	const createCheckoutLinkMutation = useMutation(
		orpc.payments.createCheckoutLink.mutationOptions(),
	);

	const onSelectPlan = async (
		planId: PlanId,
		interval: "month" | "year",
		provider: SubscriptionCheckoutProvider | null,
	) => {
		if (hasSubscription || checkoutBlocked || inflight.current) return;
		const starter = planId === "starter" && interval === "month";
		trackCheckoutStage("purchase_clicked", "PLAN");
		captureCheckoutTrigger();
		if (!(userId || organizationId)) {
			if (starter) trackStarterAction("starter_sign_in_requested");
			router.push(
				`/login?redirectTo=${encodeURIComponent(upgradeHref({ planId, interval }, locale))}`,
			);
			return;
		}

		if (!provider) {
			setCheckoutUnavailable(true);
			trackCheckoutStage("checkout_failed", "PLAN", { code: "SERVICE_UNAVAILABLE" });
			return;
		}

		if (!payment.acquire(`plan:${planId}`)) return;
		const action = payment.getSnapshot();
		ownedAction.current = action;
		const request = Symbol("subscription-checkout");
		inflight.current = request;
		const isCurrent = () =>
			mounted.current &&
			currentScope.current === scope &&
			inflight.current === request &&
			payment.getSnapshot() === action;
		setCheckoutConflict(null);
		setCheckoutUnavailable(false);
		const selection: CheckoutSelection = { provider, planId, interval };
		const checkoutAttemptKey = checkoutAttempts.current.begin(selection);
		const originatingPath = window.location.pathname + window.location.search;

		try {
			const attribution = await getCurrentCheckoutAttribution();
			if (!isCurrent()) return;
			trackCheckoutStage("checkout_requested", "PLAN");
			if (starter) trackStarterAction("starter_checkout_requested");
			const { checkoutLink, checkoutIntentId } = await createCheckoutLinkMutation.mutateAsync({
				provider,
				planId,
				interval,
				idempotencyKey: checkoutAttemptKey,
				attribution,
			});
			if (!isCurrent()) return;

			void saasGrowthFunnel.checkoutStarted(checkoutAttemptKey, planId).catch(() => undefined);
			checkoutAttempts.current.succeeded(selection);
			clearCheckoutTrigger();
			bindVideoEffectPaymentReturn(ownerId ?? undefined, checkoutIntentId, originatingPath);
			payment.redirecting();
			trackCheckoutStage("checkout_redirected", "PLAN");
			if (starter) trackStarterAction("starter_checkout_redirected");
			window.location.href = checkoutLink;
		} catch (error) {
			if (!isCurrent()) return;
			trackCheckoutStage("checkout_failed", "PLAN", error);
			if (starter) trackStarterAction("starter_checkout_failed");
			const conflict = error instanceof Error && "code" in error && error.code === "CONFLICT";
			if (conflict)
				setCheckoutConflict(
					error.message === "PAYMENT_SUBSCRIPTION_ALREADY_EXISTS" ? "subscription" : "pending",
				);
			else setCheckoutUnavailable(true);
			if (conflict) await pending.refetch();
		} finally {
			if (payment.getSnapshot() === action) payment.release();
			if (inflight.current === request) inflight.current = null;
			if (ownedAction.current === action) ownedAction.current = null;
		}
	};

	if (hasSubscription) {
		return <SubscriptionCheckoutNotice blockers={subscriptionBlockers} />;
	}
	const notices = (
		<>
			{checkoutConflict && (
				<p className="mb-4 text-sm text-destructive" role="alert">
					{t(
						checkoutConflict === "subscription"
							? "pricing.subscriptionAlreadyExists"
							: "pricing.checkoutAlreadyPending",
					)}
				</p>
			)}
			{(checkoutUnavailable || (authenticated && pending.isError)) && (
				<p className="mb-4 text-sm text-destructive" role="alert">
					{t("pricing.checkoutUnavailable")}
				</p>
			)}
		</>
	);
	if (compact) {
		// No implicit substitution when a monthly-only selection switches to yearly billing.
		const selectedPrice = getPlanEntitlement(selectedPlan).prices.find(
			(price) => price.interval === interval,
		);
		const focused = reviewStarter && selectedPlan === "starter" && interval === "month";
		const editorCost = initialSelection?.creditsPerEdit;
		if (focused && hasPendingCheckout) {
			// The outstanding order can be for a different plan or interval.
			return (
				<div className={cn("studio-upgrade-picker", className)} data-test="upgrade-plan-picker">
					<PendingSubscriptionCheckout compact />
				</div>
			);
		}
		return (
			<div className={cn("studio-upgrade-picker", className)} data-test="upgrade-plan-picker">
				{ownerId && !organizationId && !hasSubscription && (
					<SubscriptionCompensationBanner ownerId={ownerId} />
				)}
				{focused ? (
					<div className="starter-review-summary" data-plan-id={selectedPlan}>
						<div className="starter-review-copy">
							<strong>
								{t("pricing.monthlyCredits", { credits: starterPlan.monthlyCredits })}
							</strong>
							<p>
								{editorCost &&
								Number.isSafeInteger(editorCost) &&
								editorCost > 0 &&
								editorCost <= starterPlan.monthlyCredits
									? t("pricing.upgrade.editorExample", {
											count: Math.floor(starterPlan.monthlyCredits / editorCost),
											cost: editorCost,
										})
									: t("pricing.upgrade.starterExample", {
											count: Math.floor(
												starterPlan.monthlyCredits / IMAGE_SKU_CREDIT_COSTS["gpt-image-2-1k"],
											),
										})}
							</p>
						</div>
						<button
							ref={compare}
							type="button"
							data-test="starter-compare"
							disabled={Boolean(payment.action)}
							onClick={() => {
								focusChoice.current = true;
								onReviewStarter?.(false);
							}}
						>
							{t("pricing.upgrade.comparePlans")}
							<ChevronRightIcon className="size-4" aria-hidden />
						</button>
					</div>
				) : (
					<>
						<fieldset
							disabled={Boolean(payment.action)}
							className="mb-3 border-white/10 bg-white/5 p-1 flex shrink-0 rounded-full border"
						>
							<legend className="sr-only">{t("pricing.upgrade.billingPeriod")}</legend>
							{(["month", "year"] as const).map((value) => (
								<button
									key={value}
									type="button"
									aria-pressed={interval === value}
									onClick={() => chooseInterval(value)}
									className={cn(
										"min-h-10 px-4 text-sm font-semibold flex-1 rounded-full transition disabled:cursor-wait",
										interval === value ? "bg-[#e7ddff] text-[#291d3d]" : "text-[#b8adbf]",
									)}
								>
									{t(value === "month" ? "pricing.monthly" : "pricing.yearly")}
								</button>
							))}
						</fieldset>
						{interval === "year" &&
							selectedPlan !== "starter" &&
							!hasPendingCheckout &&
							monthlyStarter &&
							onReviewStarter && (
								<button
									type="button"
									ref={exposure}
									className="starter-picker-shortcut"
									data-test="starter-picker-shortcut"
									disabled={checkoutBlocked}
									onClick={(event) => {
										trackStarterClick("plan_picker", event.currentTarget);
										setInterval("month");
										setSelectedPlan("starter");
										focusChoice.current = true;
										onReviewStarter(true);
									}}
								>
									{t("pricing.upgrade.starterMonthlyPrice", {
										price: format.number(monthlyStarter.amount, {
											style: "currency",
											currency: monthlyStarter.currency,
										}),
									})}
									<ArrowRightIcon className="size-4" aria-hidden />
								</button>
							)}
						<div ref={planList} className="studio-upgrade-plan-list" data-test="upgrade-plan-list">
							<fieldset disabled={Boolean(payment.action)} className="gap-3 grid">
								<legend className="sr-only">{t("pricing.choosePlan")}</legend>
								{PAID_PLAN_IDS.map((planId) => {
									const plan = getPlanEntitlement(planId);
									const price = plan.prices.find((entry) => entry.interval === interval);
									if (!price) return null;
									const annual =
										interval === "year" ? calculateAnnualBillingPrice(plan.prices) : null;
									const savings =
										interval === "year" ? calculateAnnualPlanPricing(plan.prices) : null;
									return (
										<label
											key={planId}
											ref={planId === "starter" ? exposure : undefined}
											className={cn(
												"studio-upgrade-plan-option min-h-28 gap-3 p-4 relative cursor-pointer items-center rounded-2xl border transition has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[#c6b1ff]",
												selectedPlan === planId
													? "border-[#b79cff] bg-[#b79cff]/10"
													: "border-white/10 bg-white/[0.025] hover:border-white/25",
												payment.action && "cursor-wait opacity-70",
											)}
										>
											<input
												ref={selectedPlan === planId ? selectedInput : undefined}
												type="radio"
												name="upgrade-plan"
												value={planId}
												checked={selectedPlan === planId}
												onClick={(event) => {
													if (payment.action) return;
													if (planId === "starter" && interval === "month")
														trackStarterClick(
															"plan_picker",
															event.currentTarget.closest("label") ?? event.currentTarget,
														);
													else trackPricingSelection("plan", planId);
												}}
												onChange={() => setSelectedPlan(planId)}
												className="size-5 shrink-0 accent-[#b79cff]"
											/>
											<span className="min-w-0 flex-1">
												<span className="text-lg font-semibold text-white block">
													{t(`pricing.products.${planId}.title`)}
												</span>
												<span className="mt-1 text-xs block text-[#c8b5f8]">
													{t("pricing.monthlyCredits", { credits: plan.monthlyCredits })}
												</span>
											</span>
											<span className="studio-upgrade-plan-price shrink-0 text-right">
												<span className="text-2xl font-semibold text-white">
													{format.number(annual?.monthlyEquivalent ?? price.amount, {
														style: "currency",
														currency: price.currency,
														maximumFractionDigits: 2,
													})}
												</span>
												<span className="text-xs text-[#b8adbf]">
													/{t("pricing.month", { count: 1 })}
												</span>
												{annual && (
													<span className="mt-1 text-xs block text-[#b8adbf]">
														{t("pricing.annualTotal", {
															total: format.number(annual.total, {
																style: "currency",
																currency: annual.currency,
																maximumFractionDigits: 0,
															}),
														})}
														{savings && (
															<span className="ml-2 text-[#c8b5f8]">
																−{savings.savingsPercent}%
															</span>
														)}
													</span>
												)}
											</span>
										</label>
									);
								})}
							</fieldset>
						</div>
					</>
				)}
				<div className="studio-checkout-footer">
					{notices}
					{!hasPendingCheckout && !selectedPrice && (
						<output className="pt-3 text-sm block text-[#e7ddff]">{t("pricing.choosePlan")}</output>
					)}
					{!hasPendingCheckout && selectedPrice && (
						<div
							className="gap-3 pt-3 text-sm flex items-center justify-between text-[#e7ddff]"
							data-test="checkout-selection"
						>
							<strong>{t(`pricing.products.${selectedPlan}.title`)}</strong>
							<span>
								{format.number(selectedPrice.amount, {
									style: "currency",
									currency: selectedPrice.currency,
									maximumFractionDigits: 2,
								})}
								/{t(interval === "year" ? "pricing.year" : "pricing.month", { count: 1 })}
							</span>
						</div>
					)}
					{selectedPrice && (
						<CheckoutControls
							planId={selectedPlan}
							interval={interval}
							recommended
							authenticated={authenticated}
							active={active}
							loading={loading === selectedPlan}
							disabled={checkoutBlocked}
							hideAction={hasPendingCheckout}
							onCheckout={(provider) => onSelectPlan(selectedPlan, interval, provider)}
							compact
						/>
					)}
					{authenticated && <PendingSubscriptionCheckout compact />}
					{!hasPendingCheckout && selectedPrice && (
						<output
							className="mt-3 text-xs leading-5 block text-center text-[#a99cb5]"
							aria-live="polite"
						>
							{payment.action
								? t(
										payment.action.stage === "redirecting"
											? "pricing.upgrade.redirectingHint"
											: "pricing.upgrade.processingHint",
									)
								: t(
										selectedPlan === "starter"
											? "pricing.upgrade.starterTerms"
											: "pricing.upgrade.secureHint",
									)}
						</output>
					)}
				</div>
			</div>
		);
	}

	const filteredPlans = Object.entries(plans).filter(
		([planId, plan]) => planId !== activePlanId && !plan.hidden,
	);
	const hasSubscriptions = filteredPlans.some(
		([, plan]) => "prices" in plan && plan.prices.some((price) => price.type === "subscription"),
	);
	const visiblePlans = filteredPlans.flatMap(([planId, plan]) => {
		const price =
			"prices" in plan
				? plan.prices.find(
						(price) =>
							(price.type === "one-time" || price.interval === interval) &&
							price.currency === localeCurrency,
					)
				: undefined;
		return price || "isEnterprise" in plan ? [{ planId, plan, price }] : [];
	});
	return (
		<div className={cn("@container", className)}>
			{ownerId && !organizationId && !hasSubscription && (
				<SubscriptionCompensationBanner ownerId={ownerId} />
			)}
			{(userId || organizationId) && <PendingSubscriptionCheckout />}
			{checkoutConflict && (
				<p className="mb-4 text-sm text-center text-destructive" role="alert">
					{t(
						checkoutConflict === "subscription"
							? "pricing.subscriptionAlreadyExists"
							: "pricing.checkoutAlreadyPending",
					)}
				</p>
			)}
			{checkoutUnavailable && (
				<p className="mb-4 text-sm text-center text-destructive" role="alert">
					{t("pricing.checkoutUnavailable")}
				</p>
			)}
			{hasSubscriptions && (
				<div className="mb-6 flex justify-center">
					<Tabs
						value={interval}
						onValueChange={(value) => chooseInterval(value as typeof interval)}
						data-test="price-table-interval-tabs"
					>
						<TabsList className="border-foreground/10">
							<TabsTrigger value="month" disabled={Boolean(payment.action)}>
								{t("pricing.monthly")}
							</TabsTrigger>
							<TabsTrigger value="year" disabled={Boolean(payment.action)}>
								{t("pricing.yearly")}
							</TabsTrigger>
						</TabsList>
					</Tabs>
				</div>
			)}
			<div
				className={cn("gap-4 grid grid-cols-1", {
					"@xl:grid-cols-2": visiblePlans.length >= 2,
					"@3xl:grid-cols-3": visiblePlans.length === 3,
					"@5xl:grid-cols-4": visiblePlans.length >= 4,
				})}
			>
				{visiblePlans.map(({ planId, plan, price }) => {
					const recommended = plan.recommended ?? false;

					const planDataEntry = planData[planId as keyof typeof planData];

					if (!planDataEntry) {
						return null;
					}

					const { title, description, features } = planDataEntry;

					return (
						<div
							key={planId}
							className={cn("p-6 rounded-3xl border bg-card", {
								"border-primary": recommended,
							})}
							data-test="price-table-plan"
						>
							<div className="gap-4 flex h-full flex-col justify-between">
								<div>
									{recommended && (
										<div className="-mt-9 flex justify-center">
											<div className="mb-2 h-6 gap-1.5 px-2 py-1 font-semibold text-xs flex w-auto items-center rounded-full bg-primary text-primary-foreground">
												<StarIcon className="size-3" />
												{t("pricing.recommended")}
											</div>
										</div>
									)}
									<h3
										className={cn("my-0 font-semibold text-2xl", {
											"font-bold text-primary": recommended,
										})}
									>
										{title}
									</h3>
									{description && (
										<div className="prose mt-2 text-sm text-foreground/60">{description}</div>
									)}

									{!!features?.length && (
										<ul className="mt-4 gap-2 text-sm grid list-none">
											{features.map((feature, key) => (
												<li key={key} className="flex items-center justify-start">
													<CheckIcon className="mr-2 size-4 text-primary" />
													<span>{feature}</span>
												</li>
											))}
										</ul>
									)}

									{price && "trialPeriodDays" in price && price.trialPeriodDays && (
										<div className="mt-4 font-medium text-sm flex items-center justify-start text-primary opacity-80">
											<BadgePercentIcon className="mr-2 size-4" />
											{t("pricing.trialPeriod", {
												days: price.trialPeriodDays,
											})}
										</div>
									)}
								</div>

								<div>
									{price && (
										<strong
											className="font-medium text-2xl lg:text-3xl block"
											data-test="price-table-plan-price"
										>
											{format.number(price.amount, {
												style: "currency",
												currency: price.currency,
											})}
											{"interval" in price && (
												<span className="font-normal text-xs opacity-60">
													{" / "}
													{interval === "month"
														? t("pricing.month", {
																count: 1,
															})
														: t("pricing.year", {
																count: 1,
															})}
												</span>
											)}
											{organizationId && "seatBased" in price && price.seatBased && (
												<span className="font-normal text-xs opacity-60">
													{" / "}
													{t("pricing.perSeat")}
												</span>
											)}
										</strong>
									)}

									{price?.type === "subscription" && isPaidPlanId(planId) ? (
										<CheckoutControls
											planId={planId}
											interval={price.interval}
											recommended={recommended}
											authenticated={Boolean(userId || organizationId)}
											loading={loading === planId}
											disabled={checkoutBlocked}
											onCheckout={(provider) => onSelectPlan(planId, price.interval, provider)}
										/>
									) : (
										<Button
											className="mt-4 w-full"
											variant={recommended ? "primary" : "secondary"}
											onClick={() => setCheckoutUnavailable(true)}
										>
											{userId || organizationId ? t("pricing.choosePlan") : t("pricing.getStarted")}
											<ArrowRightIcon className="ml-2 size-4" />
										</Button>
									)}
								</div>
							</div>
						</div>
					);
				})}
			</div>
		</div>
	);
}

function CheckoutControls({
	active = true,
	planId,
	interval,
	recommended,
	authenticated,
	loading,
	disabled,
	onCheckout,
	compact = false,
	hideAction = false,
}: {
	active?: boolean;
	planId: PlanId;
	interval: "month" | "year";
	recommended: boolean;
	authenticated: boolean;
	loading: boolean;
	disabled: boolean;
	onCheckout: (provider: SubscriptionCheckoutProvider | null) => void;
	compact?: boolean;
	hideAction?: boolean;
}) {
	const t = useTranslations();
	const payment = usePaymentAction();
	const [selectedProvider, setSelectedProvider] = useState<SubscriptionCheckoutProvider | null>(
		null,
	);
	const availability = useQuery({
		...orpc.payments.getProviderAvailability.queryOptions({ input: { planId, interval } }),
		enabled: authenticated && active,
		placeholderData: keepPreviousData,
		staleTime: 30_000,
		refetchOnWindowFocus: true,
	});
	const providers = filterSubscriptionCheckoutProviders(
		availability.data?.providers
			.filter(({ capabilities }) => capabilities.checkout)
			.map(({ name }) => name) ?? [],
	);
	const provider =
		selectedProvider && providers.includes(selectedProvider)
			? selectedProvider
			: (providers[0] ?? null);
	const unavailable =
		authenticated && (availability.isError || (!availability.isPending && providers.length === 0));
	const validating = authenticated && (availability.isPending || availability.isPlaceholderData);

	return (
		<>
			{authenticated && providers.length > 0 && (
				<PaymentProviderSelector
					name={`${planId}-${interval}-provider`}
					providers={providers}
					value={provider}
					onValueChange={(nextProvider) => {
						if (isSubscriptionCheckoutProvider(nextProvider)) {
							setSelectedProvider(nextProvider);
						}
					}}
					disabled={Boolean(payment.action)}
				/>
			)}
			{authenticated && providers.length === 0 && !unavailable && (
				<output
					className="mt-3 min-h-16 text-sm flex items-center text-muted-foreground"
					aria-live="polite"
				>
					{t("pricing.paymentOptionsLoading")}
				</output>
			)}
			{unavailable && (
				<p className="mt-3 text-sm text-destructive" role="alert">
					{t("payments.providerSelector.unavailable")}
				</p>
			)}
			{!hideAction && (
				<Button
					className={cn("mt-4 w-full", compact && "min-h-12 rounded-xl")}
					variant={recommended ? "primary" : "secondary"}
					onClick={() => onCheckout(authenticated ? provider : null)}
					loading={loading || validating}
					disabled={disabled || (authenticated && (!provider || unavailable || validating))}
					aria-busy={loading || validating}
					data-test="subscription-checkout"
				>
					{loading
						? t(
								payment.action?.stage === "redirecting"
									? "pricing.upgrade.redirecting"
									: "pricing.upgrade.processing",
							)
						: compact
							? t(
									authenticated
										? "pricing.upgrade.continuePayment"
										: "pricing.upgrade.signInContinue",
								)
							: authenticated
								? t("pricing.choosePlan")
								: t("pricing.getStarted")}
					<ArrowRightIcon className="ml-2 size-4" />
				</Button>
			)}
		</>
	);
}

function createGrowthAttemptKey(): string {
	if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
		return crypto.randomUUID();
	}
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
