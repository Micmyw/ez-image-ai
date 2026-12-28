"use client";

import { useSession } from "@auth/hooks/use-session";
import { creditAccountOwnerId, creditAccountQueryOptions } from "@media/lib/credit-account-query";
import { useUpgrade } from "@payments/components/upgrade-context";
import { usePaymentAction } from "@payments/hooks/use-payment-action";
import { defaultUpgradeSelection, upgradeHref } from "@payments/lib/upgrade-selection";
import {
	generationErrorCategory,
	textLengthBucket,
	type GenerationDiagnostics,
} from "@repo/utils/lib/generation-diagnostics";
import { trackGenerationAction, useGenerationAnalytics } from "@shared/hooks/generation-analytics";
import { useQuery } from "@tanstack/react-query";
import { Check, Clapperboard, Coins, Copy, LoaderCircle, Sparkles, X } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { validateVideoDraft } from "../video-v1/model";
import type { useVideoWorkspace } from "../video-v1/VideoWorkspace";
import { shorterWithinBalance, studioQuote } from "./studio-price";

import magiStyles from "./studio.module.css";

type Workspace = ReturnType<typeof useVideoWorkspace>;

export function StudioAction({
	workspace: w,
	model,
	tryPrompt,
	canGenerate,
	copy,
	copied,
	reading,
	appearance,
}: {
	workspace: Workspace;
	model: string;
	tryPrompt: () => void;
	canGenerate: boolean;
	copy?: () => void;
	copied?: boolean;
	reading: boolean;
	appearance?: {
		prefix: string;
		returnPath: string;
		styles: Record<string, string>;
		autoLabel?: string;
		compact?: boolean;
		shortfallAction?: (balance: string) => ReactNode;
	};
}) {
	const t = useTranslations("magi");
	const locale = useLocale();
	const prefix = appearance?.prefix ?? "magi";
	const styles = appearance?.styles ?? magiStyles;
	const returnPath =
		appearance?.returnPath ??
		(["de", "es", "fr"].includes(locale) ? "/magi-2?lang=" + locale : "/magi-2");
	const v = useTranslations("videoV1");
	const session = useSession();
	const { user } = session;
	const ownerId = creditAccountOwnerId(session);
	const account = useQuery(creditAccountQueryOptions(ownerId));
	const openUpgrade = useUpgrade();
	const payment = usePaymentAction();
	const { draft } = w;
	const dialog = useRef<HTMLDialogElement>(null);
	const [review, setReview] = useState<string | null>(null);
	const quote = studioQuote(w);
	const credits = quote?.credits ?? w.previewCredits;
	const waiting = w.catalogPending || Boolean(w.busy);
	const canSubmit = w.registered && w.enabled && !w.invalidFrame && Boolean(credits);
	const showCopy = Boolean(copy) && !canGenerate && !w.confirmation && !w.catalogError && !waiting;
	const empty = !draft.prompt.trim();
	// Use the header's owner-scoped balance for guidance. Only server admission
	// can authorize a reservation, and a pending request always keeps its identity.
	const balance =
		ownerId && canSubmit && !waiting && !w.confirmation && !account.isError
			? account.data?.spendableCredits
			: undefined;
	const gap =
		balance && credits && /^\d+$/.test(balance) && /^[1-9]\d*$/.test(credits)
			? BigInt(credits) - BigInt(balance)
			: null;
	const short = gap !== null && gap > 0n;
	const alternative = short && balance ? shorterWithinBalance(w, balance) : null;
	const balanceText =
		gap !== null && balance
			? gap > 0n
				? t("shortfall", { balance, gap: gap.toString(), seconds: draft.duration })
				: t("remainder", { balance, left: (-gap).toString() })
			: null;
	const fingerprint = JSON.stringify([
		user?.id,
		draft,
		credits,
		w.previewPricing,
		w.quote?.quoteId,
		canSubmit,
		short,
	]);
	const diagnostics = {
		mediaKind: "video" as const,
		publicModel: draft.productKey,
		textLength: textLengthBucket(draft.prompt.trim().length),
		inputCount: draft.inputAssetId ? 1 : 0,
		duration: draft.duration,
		resolution: draft.resolution as GenerationDiagnostics["resolution"],
		aspectRatio: (draft.aspectRatio === "adaptive"
			? "auto"
			: draft.aspectRatio) as GenerationDiagnostics["aspectRatio"],
		sound: draft.sound,
	};
	useGenerationAnalytics({
		...diagnostics,
		phase: w.error ? "blocked" : w.uploading ? "uploading" : quote ? "quote" : "editing",
		...(w.error ? { reason: generationErrorCategory(w.error) } : {}),
	});
	useEffect(() => {
		if (review && review !== fingerprint) dialog.current?.close();
	}, [review, fingerprint]);

	function start() {
		if (w.confirmation) {
			w.onConfirm();
			return;
		}
		if (w.catalogError) {
			w.onRetryCatalog();
			return;
		}
		if (showCopy) {
			if (empty) tryPrompt();
			else copy?.();
			return;
		}
		if (!w.registered) {
			w.onSignIn();
			return;
		}
		if (!canSubmit) return;
		if (short) {
			if (payment.action) return;
			const packs = { ...defaultUpgradeSelection, view: "credit-packs" as const };
			if (openUpgrade) openUpgrade(packs);
			else window.location.assign(upgradeHref(packs, locale));
			return;
		}
		if (validateVideoDraft(draft)) {
			w.onGenerate();
			return;
		}
		trackGenerationAction({ ...diagnostics, phase: "quote" });
		setReview(fingerprint);
		dialog.current?.showModal();
	}
	function confirm() {
		if (
			!canSubmit ||
			short ||
			review !== fingerprint ||
			w.busy ||
			w.uploading ||
			reading ||
			w.locked
		)
			return;
		dialog.current?.close();
		trackGenerationAction({ ...diagnostics, phase: "confirm" });
		if (quote) w.onConfirm();
		else w.onGenerate();
	}
	const label = waiting
		? w.busy
			? v("submitting")
			: t("pending")
		: w.confirmation
			? v("confirmSameRequest")
			: w.catalogError
				? v("retryAccess")
				: showCopy
					? t(empty ? "tryPrompt" : copied ? "copied" : "copy")
					: !w.registered
						? t("signIn")
						: short
							? t("viewCredits")
							: quote
								? v("reviewPrice")
								: t("generate");
	return (
		<>
			<button
				type="button"
				className={styles.primary}
				onClick={start}
				data-test={prefix + "-action"}
				disabled={
					!w.ready ||
					w.invalidFrame ||
					waiting ||
					reading ||
					w.uploading ||
					(!w.confirmation &&
						(w.locked ||
							(short && Boolean(payment.action)) ||
							(!short && !showCopy && !w.catalogError && empty)))
				}
			>
				{waiting ? (
					<LoaderCircle size={17} className={styles.spin} aria-hidden />
				) : showCopy ? (
					empty ? (
						<Sparkles size={17} aria-hidden />
					) : copied ? (
						<Check size={17} aria-hidden />
					) : (
						<Copy size={16} aria-hidden />
					)
				) : short ? (
					<Coins size={17} aria-hidden />
				) : (
					<Clapperboard size={17} aria-hidden />
				)}
				{label}
			</button>
			<div className={styles.feedback} aria-live="polite">
				{w.confirmation && !w.busy ? (
					<p>{v("retrySameRequest")}</p>
				) : showCopy ? (
					<p>{t("unavailable", { model })}</p>
				) : (
					!w.confirmation &&
					!waiting &&
					!w.catalogError &&
					(short ? (
						<p data-test={prefix + "-shortfall"} data-clarity-mask="true">
							{balanceText} {balance && appearance?.shortfallAction?.(balance)}
							{alternative && (
								<button
									type="button"
									disabled={w.locked || w.uploading || reading}
									onClick={() => w.onChange({ duration: alternative.duration })}
								>
									{t("shorterOption", {
										seconds: alternative.duration,
										credits: alternative.credits,
									})}
								</button>
							)}
							<button
								type="button"
								aria-label={t("refresh")}
								disabled={account.isFetching}
								onClick={() => void account.refetch()}
							>
								{t("refresh")}
							</button>
						</p>
					) : (
						!appearance?.compact && <p>{t("priceDetail")}</p>
					))
				)}
				{quote && !w.confirmation && <p>{v("priceChanged")}</p>}
				{w.quoteExpired && !w.confirmation && w.error !== "quoteExpired" && (
					<p>{v("errors.quoteExpired")}</p>
				)}
				{w.error && (
					<p role="alert">
						{v(`errors.${w.error}`)}
						{w.error === "unauthorized" && (
							<button type="button" onClick={w.onSignIn}>
								{v("signInToGenerate")}
							</button>
						)}
					</p>
				)}
				{w.storageUnavailable && (
					<p>
						{v("draftStorageUnavailable")}{" "}
						{!w.registered && (
							<a href={"/login?redirectTo=" + encodeURIComponent(returnPath)}>
								{t("unsignedLogin")}
							</a>
						)}
					</p>
				)}
			</div>
			<dialog
				className={styles.confirm}
				ref={dialog}
				aria-labelledby={prefix + "-review"}
				onClose={() => setReview(null)}
			>
				<button type="button" aria-label={t("cancel")} onClick={() => dialog.current?.close()}>
					<X size={19} aria-hidden />
				</button>
				<h2 id={prefix + "-review"}>{v("reviewPrice")}</h2>
				<strong>
					{model} · {draft.duration} s ·{" "}
					{draft.aspectRatio === "adaptive"
						? (appearance?.autoLabel ?? draft.aspectRatio)
						: draft.aspectRatio}{" "}
					·{" "}
					{draft.hungryCat || draft.resolution === "4k"
						? draft.resolution.toUpperCase()
						: draft.resolution}
				</strong>
				<p>
					{v(draft.inputAssetId ? "imageMode" : "textMode")} ·{" "}
					{t(draft.sound ? "soundOn" : "soundOff")}
				</p>
				{balanceText && (
					<p data-test={prefix + "-balance"} data-clarity-mask="true">
						{balanceText}
					</p>
				)}
				<p>{v("quoteHint")}</p>
				<button
					type="button"
					className={styles.primary}
					onClick={confirm}
					disabled={
						!canSubmit || short || review !== fingerprint || w.locked || w.uploading || reading
					}
				>
					{v("confirm", { credits: credits ?? "" })}
				</button>
			</dialog>
		</>
	);
}
