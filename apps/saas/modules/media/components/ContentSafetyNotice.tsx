"use client";

import { isPublicModerationReason } from "@repo/config/client";
import { Alert, AlertDescription } from "@repo/ui/components/alert";
import { Button } from "@repo/ui/components/button";
import { trackBrowserGrowthEvent } from "@repo/utils/lib/growth-analytics-browser";
import { useCookieConsent } from "@shared/hooks/cookie-consent";
import { useGrowthExperiment } from "@shared/hooks/use-growth-experiment";
import { InfoIcon, ShieldAlertIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import type { Ref } from "react";

import { LazyPortraitPackInvitation } from "../../portrait-packs/components/LazyPortraitPackInvitation";

export type SafetyBillingOutcome =
	| "beforeGeneration"
	| "waived"
	| "charged"
	| "providerRejection"
	| "pending"
	| "returned"
	| "noCharge"
	| "sponsored"
	| "summary";

function OutfitPromptActions({
	onRevise,
	onNewPrompt,
}: {
	onRevise: () => void;
	onNewPrompt: (prompt: string) => void;
}) {
	const t = useTranslations("media.safety");
	const { policyReady, userHasConsented } = useCookieConsent();
	const experiment = useGrowthExperiment("editor-outfit-v1", userHasConsented);
	const offerOutfit = userHasConsented ? experiment.variant === "outfit" : policyReady;
	return (
		<div ref={experiment.exposureRef} className="gap-2 flex flex-wrap">
			<Button type="button" variant="primary" className="min-h-11 h-auto" onClick={onRevise}>
				{t("editInstruction")}
			</Button>
			{offerOutfit && (
				<Button
					type="button"
					size="sm"
					variant="secondary"
					className="min-h-11 h-auto"
					onClick={() => {
						if (userHasConsented) experiment.trackClick();
						onNewPrompt(t("outfitPrompt"));
						onRevise();
					}}
				>
					{t("tryOutfit")}
				</Button>
			)}
		</div>
	);
}

export function ContentSafetyNotice({
	stage,
	outcome,
	reason,
	billing,
	credits = "0",
	fundingSource = "CREDITS",
	jobId,
	headingRef,
	onRevise,
	onNewPrompt,
	onStartPortrait,
	providerRejection = false,
	offerPortraitPack = false,
	className,
}: {
	stage: "prompt" | "input" | "output";
	outcome: "blocked" | "review" | "unsupportedLanguage" | "unavailable";
	reason?: string | null;
	billing: SafetyBillingOutcome;
	credits?: string;
	fundingSource?: "CREDITS" | "IMAGE_PASS";
	jobId?: string;
	headingRef?: Ref<HTMLHeadingElement>;
	onRevise?: () => void;
	onNewPrompt?: (prompt: string) => void;
	onStartPortrait?: () => void;
	providerRejection?: boolean;
	offerPortraitPack?: boolean;
	className?: string;
}) {
	const t = useTranslations("media.safety");
	const pass = useTranslations("imagePass");
	const styles = useTranslations("studio.photoStyles");
	const blocked = outcome === "blocked";
	const safeReason = isPublicModerationReason(reason) ? reason : "restrictedContent";
	const blockedPrompt = blocked && stage === "prompt" && billing === "beforeGeneration";
	const startDifferentPrompt = blockedPrompt && safeReason !== "sexualContent" && !!onNewPrompt;
	const pendingProviderBilling = blocked && providerRejection && billing === "pending";
	const showPortraitRecovery = blocked && !pendingProviderBilling && safeReason === "sexualContent";
	const canRevise =
		!pendingProviderBilling &&
		(blocked ||
			outcome === "review" ||
			outcome === "unsupportedLanguage" ||
			(stage === "input" && billing === "beforeGeneration"));
	const billingMessage =
		billing === "pending"
			? t(fundingSource === "IMAGE_PASS" ? "billing.pendingPass" : "billing.pending")
			: fundingSource === "IMAGE_PASS"
				? pass("fundingPolicy")
				: t(`billing.${billing}`, { credits });
	const Icon = blocked ? ShieldAlertIcon : InfoIcon;
	const linkClass =
		"inline-flex min-h-8 items-center rounded-sm underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-4";
	return (
		<Alert
			data-test="content-safety-notice"
			variant="default"
			className={`min-w-0 [overflow-wrap:anywhere] ${blocked ? "border-amber-500/60 bg-card text-card-foreground" : "border-border bg-muted/40"} ${className ?? ""}`}
		>
			<Icon aria-hidden="true" />
			<h3
				ref={headingRef}
				tabIndex={headingRef ? -1 : undefined}
				className="text-base font-semibold leading-snug"
			>
				{t(
					providerRejection
						? "titles.providerBlocked"
						: startDifferentPrompt
							? "titles.differentRequest"
							: blocked
								? `titles.${stage}`
								: `titles.${outcome}`,
				)}
			</h3>
			<AlertDescription className="space-y-3">
				<p>
					{t(
						providerRejection
							? "summary.providerBlocked"
							: outcome === "review" || outcome === "unsupportedLanguage"
								? `summary.prompt.${outcome}`
								: `summary.${stage}.${outcome}`,
					)}
				</p>
				{billing === "beforeGeneration" && (
					<p className="font-medium">
						{fundingSource === "IMAGE_PASS" && <strong>{pass("fundingPolicyTitle")} </strong>}
						{billingMessage}
					</p>
				)}
				{blockedPrompt && safeReason === "sexualContent" && onNewPrompt && onRevise ? (
					<OutfitPromptActions onRevise={onRevise} onNewPrompt={onNewPrompt} />
				) : canRevise && onRevise ? (
					<Button
						type="button"
						variant="primary"
						className="min-h-11 h-auto"
						onClick={() => {
							if (startDifferentPrompt) onNewPrompt("");
							onRevise();
						}}
					>
						{t(
							stage === "input"
								? "replaceImage"
								: startDifferentPrompt
									? "newInstruction"
									: "editInstruction",
						)}
					</Button>
				) : null}
				<dl className="space-y-3 text-sm">
					<div>
						<dt className="font-medium">{t("reasonLabel")}</dt>
						<dd className="mt-0.5 text-muted-foreground">
							{t(
								providerRejection
									? "reasons.providerRestrictedContent"
									: blocked
										? stage === "output" &&
											billing === "sponsored" &&
											safeReason === "sexualContent"
											? "reasons.outputAdultContent"
											: `reasons.${safeReason}`
										: outcome === "review"
											? "reviewRequired"
											: outcome === "unsupportedLanguage"
												? "unsupportedLanguage"
												: "reviewUncertain",
							)}
						</dd>
					</div>
					{billing !== "beforeGeneration" && (
						<div className="p-3 rounded-lg border border-border/60 bg-background/70">
							<dt className="font-medium">
								{fundingSource === "IMAGE_PASS" ? pass("fundingPolicyTitle") : t("creditsLabel")}
							</dt>
							<dd className="mt-0.5">{billingMessage}</dd>
						</div>
					)}
					<div>
						<dt className="font-medium">{t("nextLabel")}</dt>
						<dd className="mt-0.5 text-muted-foreground">
							{t(
								pendingProviderBilling
									? "next.providerBillingPending"
									: billing === "sponsored"
										? "next.guestOutput"
										: startDifferentPrompt
											? "next.differentRequest"
											: blocked
												? `next.${stage}`
												: `next.${outcome}`,
							)}
						</dd>
					</div>
				</dl>
				{showPortraitRecovery && onStartPortrait && (
					<Button
						type="button"
						size="sm"
						variant="secondary"
						className="min-h-11"
						onClick={() => {
							onStartPortrait();
							void trackBrowserGrowthEvent({
								name: "photo_style_recovery_selected",
								properties: { photoStyle: "magazine-portrait" },
							});
						}}
					>
						{styles(stage === "input" ? "portraitNewPhoto" : "portrait")}
					</Button>
				)}
				<div className="gap-x-4 gap-y-2 text-sm flex flex-wrap">
					<a href="/terms" target="_blank" rel="noopener noreferrer" className={linkClass}>
						{t("policy")}
					</a>
					<a
						href="/contact#report-content"
						target="_blank"
						rel="noopener noreferrer"
						className={linkClass}
					>
						{t(blocked ? "appeal" : "support")}
					</a>
				</div>
				{showPortraitRecovery && offerPortraitPack && (
					<LazyPortraitPackInvitation autoOpen={false} />
				)}
				{jobId && (
					<p className="text-xs text-muted-foreground">
						{t("reference")} <code className="mt-1 block break-all select-all">{jobId}</code>
					</p>
				)}
			</AlertDescription>
		</Alert>
	);
}
