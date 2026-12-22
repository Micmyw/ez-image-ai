"use client";

import { useSessionQuery } from "@auth/lib/api";
import { imagePassBalanceQueryOptions } from "@media/lib/image-pass-query";
import { IMAGE_PASS_PUBLIC_OFFER } from "@repo/config/client";
import { isLocale } from "@repo/i18n";
import { Logo } from "@repo/ui/components/logo";
import { orpc } from "@shared/lib/orpc-query-utils";
import {
	captureCheckoutTrigger,
	clearCheckoutTrigger,
	getCurrentCheckoutAttribution,
} from "@shared/lib/purchase-attribution";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
	ArrowLeftIcon,
	ArrowRightIcon,
	CheckIcon,
	ChevronDownIcon,
	Loader2Icon,
} from "lucide-react";
import { useTranslations, useLocale } from "next-intl";
import Link from "next/link";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { useCheckoutStatePolling } from "../hooks/use-checkout-state-polling";
import { useEditorContinuePath } from "../hooks/use-editor-continue-path";
import { usePaymentAction } from "../hooks/use-payment-action";
import { reportCheckoutDiagnostic, redirectCheckout } from "../lib/checkout-diagnostics";
import { subscribeToCheckoutForeground } from "../lib/checkout-state-polling";
import { trackCheckoutStage } from "../lib/conversion";
import {
	clearImagePassCheckoutContext,
	readImagePassCheckoutContext,
	saveImagePassCheckoutContext,
} from "../lib/image-pass-checkout-context";
import { imagePassOfferQueryOptions } from "../lib/image-pass-offer-query";

import styles from "./ImagePassPurchase.module.css";

export function ImagePassPurchase({
	artwork,
	intentId,
	canceled = false,
}: { artwork?: ReactNode; intentId?: string; canceled?: boolean } = {}) {
	const t = useTranslations("imagePass");
	const locale = useLocale();
	const signupReturnPath =
		isLocale(locale) && locale !== "en" ? `/image-pass?lang=${locale}` : "/image-pass";
	const session = useSessionQuery();
	const user = session.data?.user;
	const ownerId = user && user.isAnonymous !== true ? user.id : null;
	const continuePath = useEditorContinuePath(ownerId);
	useEffect(() => {
		if (ownerId && intentId && canceled)
			reportCheckoutDiagnostic({ intentId, event: "return_canceled" });
	}, [ownerId, intentId, canceled]);
	const offer = IMAGE_PASS_PUBLIC_OFFER;
	const payment = usePaymentAction();
	const currentPayment = useRef(payment);
	currentPayment.current = payment;
	const balance = useQuery(imagePassBalanceQueryOptions(ownerId));
	const refreshBalance = balance.refetch;
	const availability = useQuery(imagePassOfferQueryOptions());
	const offerAvailable =
		!availability.isError && !availability.isPending && availability.data?.available === true;
	const checkout = useMutation(orpc.payments.createImagePassCheckout.mutationOptions());
	const attempt = useRef<{ ownerId: string; key: string } | null>(null);
	const pending = useRef(false);
	const ownedAction = useRef<ReturnType<typeof payment.getSnapshot>>(null);
	const currentOwner = useRef(ownerId);
	currentOwner.current = ownerId;
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			const action = currentPayment.current;
			if (ownedAction.current && action.getSnapshot() === ownedAction.current) action.release();
			ownedAction.current = null;
			pending.current = false;
		};
	}, [ownerId]);
	const [failed, setFailed] = useState(false);
	const [restored, setRestored] = useState<{ ownerId: string; intentId: string } | null>(null);
	const checkoutIntentId = restored?.ownerId === ownerId ? restored.intentId : intentId;
	useEffect(() => {
		if (!ownerId) {
			setRestored(null);
			return;
		}
		const savedIntent = intentId || readImagePassCheckoutContext(ownerId);
		setRestored(savedIntent ? { ownerId, intentId: savedIntent } : null);
	}, [ownerId, intentId]);
	const polling = useCheckoutStatePolling(
		ownerId && checkoutIntentId ? JSON.stringify([ownerId, checkoutIntentId]) : null,
		3_000,
	);
	const checkoutState = useQuery({
		...orpc.payments.getImagePassCheckoutState.queryOptions({
			input: { intentId: checkoutIntentId ?? "" },
		}),
		queryKey: ["image-pass-checkout", ownerId, checkoutIntentId],
		enabled: Boolean(ownerId && checkoutIntentId),
		refetchInterval: polling.refetchInterval,
	});
	const status = checkoutState.data?.status;
	const refreshCheckoutState = checkoutState.refetch;
	const completed = checkoutState.isSuccess && status === "COMPLETED";
	useEffect(() => {
		if (!ownerId || !checkoutIntentId || !checkoutState.isSuccess) return;
		if (status === "COMPLETED" || status === "EXPIRED" || status === "CANCELED")
			clearImagePassCheckoutContext(ownerId, checkoutIntentId);
		else saveImagePassCheckoutContext(ownerId, checkoutIntentId);
		if (completed) void refreshBalance();
	}, [ownerId, checkoutIntentId, status, checkoutState.isSuccess, completed, refreshBalance]);
	useEffect(() => {
		const restore = (event: Event) => {
			if (!ownerId) return;
			if (event.type === "pageshow" && (event as PageTransitionEvent).persisted)
				pending.current = false;
			const paymentAction = currentPayment.current;
			if (
				paymentAction.action?.key === "image-pass:paypal" &&
				paymentAction.action.stage === "redirecting"
			) {
				pending.current = false;
				paymentAction.release();
			}
			const savedIntent = readImagePassCheckoutContext(ownerId) || intentId;
			setRestored(savedIntent ? { ownerId, intentId: savedIntent } : null);
			if (savedIntent && savedIntent === checkoutIntentId) {
				polling.restart();
				void refreshCheckoutState();
			}
		};
		return subscribeToCheckoutForeground(restore);
	}, [ownerId, intentId, checkoutIntentId, refreshCheckoutState, polling]);
	const statusMessage = checkoutState.isError
		? "checkoutStatusError"
		: completed
			? "returnCompleted"
			: status === "REVIEW"
				? "returnReview"
				: status === "EXPIRED" || status === "CANCELED"
					? "checkoutNotCompleted"
					: "checkoutUnconfirmed";
	async function buy() {
		if (!ownerId || !offerAvailable || pending.current || !payment.acquire("image-pass:paypal"))
			return;
		const action = payment.getSnapshot();
		trackCheckoutStage("purchase_clicked", "IMAGE_PASS");
		ownedAction.current = action;
		pending.current = true;
		const isCurrent = () =>
			mounted.current &&
			currentOwner.current === ownerId &&
			ownedAction.current === action &&
			payment.getSnapshot() === action;
		setFailed(false);
		if (attempt.current?.ownerId !== ownerId)
			attempt.current = { ownerId, key: crypto.randomUUID() };
		captureCheckoutTrigger();
		try {
			const attribution = await getCurrentCheckoutAttribution();
			if (!isCurrent()) return;
			trackCheckoutStage("checkout_requested", "IMAGE_PASS");
			const { checkoutLink, intentId: createdIntentId } = await checkout.mutateAsync({
				provider: "paypal",
				idempotencyKey: attempt.current.key,
				attribution,
			});
			if (!isCurrent()) return;
			reportCheckoutDiagnostic({ intentId: createdIntentId, event: "link_received" });
			clearCheckoutTrigger();
			saveImagePassCheckoutContext(ownerId, createdIntentId);
			setRestored({ ownerId, intentId: createdIntentId });
			attempt.current = null;
			try {
				const returnUrl = new URL(window.location.href);
				for (const key of ["intentId", "canceled", "approved", "token"])
					returnUrl.searchParams.delete(key);
				window.history.replaceState(
					window.history.state,
					"",
					`${returnUrl.pathname}${returnUrl.search}${returnUrl.hash}`,
				);
			} catch {
				// The new intent is already recoverable even if browser history cannot be updated.
			}
			payment.redirecting();
			trackCheckoutStage("checkout_redirected", "IMAGE_PASS");
			redirectCheckout(createdIntentId, () => window.location.assign(checkoutLink));
		} catch (error) {
			trackCheckoutStage("checkout_failed", "IMAGE_PASS", error);
			if (isCurrent()) setFailed(true);
		} finally {
			if (payment.getSnapshot() === action) payment.release();
			if (ownedAction.current === action) {
				ownedAction.current = null;
				pending.current = false;
			}
		}
	}
	return (
		<section className={styles.pack} aria-labelledby="image-pass-title">
			<div className={styles.header}>
				<Logo decorative label="EzImageAI" className={styles.brand} />
				<Link
					prefetch={false}
					href={continuePath}
					data-testid="image-pass-editor-return"
					className={styles.back}
				>
					<ArrowLeftIcon aria-hidden size={15} />
					{t("back")}
				</Link>
			</div>
			{ownerId && checkoutIntentId && (
				<div
					data-testid="image-pass-checkout-status"
					data-status={checkoutState.isError ? "error" : (status ?? "loading")}
					className="mb-5 border-violet-300/25 bg-violet-400/10 p-4 rounded-2xl border"
				>
					<h2 className="text-sm font-semibold text-violet-100">{t("checkoutStatusTitle")}</h2>
					{checkoutState.isSuccess && checkoutState.data?.offer && (
						<p className="mt-2 text-sm text-violet-100">
							{t("title", { units: checkoutState.data.offer.units })} ·{" "}
							{checkoutState.data.offer.currency} {checkoutState.data.offer.amount}
						</p>
					)}
					<p className="mt-2 text-sm leading-6 text-[#d1c5df]" aria-live="polite">
						{t(statusMessage)}
					</p>
					<div className="mt-3 gap-3 flex flex-wrap items-center">
						{!completed && (
							<button
								type="button"
								data-testid="image-pass-check-status"
								onClick={() => {
									polling.restart();
									void checkoutState.refetch();
								}}
								disabled={checkoutState.isFetching}
								className="min-h-10 border-violet-300/30 px-3 text-sm text-violet-100 rounded-lg border disabled:opacity-60"
							>
								{t("checkStatus")}
							</button>
						)}
						<Link
							prefetch={false}
							href={continuePath}
							className="min-h-10 text-sm text-violet-200 inline-flex items-center underline underline-offset-4"
						>
							{t("continueGenerating")}
						</Link>
					</div>
				</div>
			)}
			{!(ownerId && checkoutIntentId) && (
				<div className={styles.gallery} aria-hidden="true">
					{artwork}
				</div>
			)}
			<h1 id="image-pass-title" className={styles.title}>
				{t("title", { units: offer.units })}
			</h1>
			<p className={styles.price}>
				<span className="sr-only">
					{offer.currency} {offer.amount}
				</span>
				<strong aria-hidden="true">
					<span>$</span>
					{offer.amount}
				</strong>
				<span className={styles.term}>
					{ownerId && checkoutIntentId ? t("newPack") : t("oneTime")}
				</span>
			</p>
			<ul className={styles.benefits}>
				{(["packModels", "packFormats", "packOnce"] as const).map((key) => (
					<li key={key}>
						<CheckIcon size={15} strokeWidth={2.75} aria-hidden />
						{t(key)}
					</li>
				))}
			</ul>
			{balance.data &&
				(balance.data.available > 0 || balance.data.reserved > 0 || checkoutIntentId) && (
					<div className={styles.balance} data-test="image-pass-balance" aria-live="polite">
						<span>{t("balance", { count: balance.data.available })}</span>
						{balance.data.reserved > 0 && (
							<span>{t("fundingReserved", { count: balance.data.reserved })}</span>
						)}
					</div>
				)}
			{(!offerAvailable || session.isPending) && (
				<p aria-live="polite" className={styles.notice}>
					{availability.isPending || session.isPending
						? t("availabilityLoading")
						: t("unavailable")}
				</p>
			)}
			{ownerId ? (
				<button
					type="button"
					data-testid="image-pass-buy"
					onClick={() => void buy()}
					disabled={!offerAvailable || Boolean(payment.action)}
					aria-busy={Boolean(payment.action?.key === "image-pass:paypal")}
					className={styles.cta}
				>
					{payment.action?.key === "image-pass:paypal" ? (
						<>
							<Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
							{t("processing")}
						</>
					) : (
						t("pay", { amount: offer.amount, currency: offer.currency })
					)}
				</button>
			) : !session.isPending && offerAvailable ? (
				<Link
					prefetch={false}
					href={`/signup?redirectTo=${encodeURIComponent(signupReturnPath)}`}
					data-testid="image-pass-sign-in"
					onClick={() => trackCheckoutStage("purchase_clicked", "IMAGE_PASS")}
					className={styles.cta}
				>
					{t("signIn")}
					<ArrowRightIcon size={18} aria-hidden />
				</Link>
			) : null}
			{failed && (
				<p role="alert" className="mt-3 text-sm leading-6 text-rose-200">
					{t("checkoutError")}
				</p>
			)}
			<details className={styles.policy}>
				<summary>
					{t("fundingPolicyTitle")}
					<ChevronDownIcon aria-hidden size={16} />
				</summary>
				<div className="space-y-3 pb-1 leading-6">
					<p data-testid="image-pass-size-rule">{t("sizeRule")}</p>
					<p>{t("separate")}</p>
					<p>{t("limits")}</p>
				</div>
			</details>
		</section>
	);
}
