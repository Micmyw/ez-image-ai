"use client";

import { ImageModelIcon } from "@media/components/ImageModelIcon";
import { getPlanEntitlement, PAID_PLAN_IDS, type PaidPlanId } from "@repo/config/client";
import { Button } from "@repo/ui/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/components/dialog";
import { cn } from "@repo/ui/lib";
import { SparklesIcon } from "lucide-react";
import { useTranslations } from "next-intl";

import { SelectedImagePassOffer } from "./SelectedImagePassOffer";
import { StarterOfferLink } from "./StarterOfferLink";

export function EditorUpgradeDialog({
	open,
	onOpenChange,
	onContinue,
	storageUnavailable = false,
	modelLabel,
	modelProductKey,
	skuKey,
	outputFormat,
	onImagePass,
	onStarter,
	requiredCredits,
	busy = false,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onContinue: () => void;
	storageUnavailable?: boolean;
	modelLabel?: string;
	modelProductKey?: string;
	skuKey?: string;
	outputFormat?: string;
	onImagePass?: () => void;
	onStarter?: () => boolean;
	requiredCredits?: number;
	busy?: boolean;
}) {
	const t = useTranslations("media.upgradeDialog");
	const create = useTranslations("media.create");
	const studio = useTranslations("studio");
	const directStarter = onStarter && requiredCredits !== undefined;

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				overlayProps={{
					className: "z-[90] bg-black/55 backdrop-blur-[2px]",
					"data-test": "editor-upgrade-backdrop",
				}}
				closeLabel={studio("closePanel")}
				className={cn(
					"studio-theme gap-5 border-white/10 p-6 shadow-2xl z-[91] max-h-[calc(100dvh-2rem)] overflow-y-auto bg-[#201827] text-[#f2ecfa]",
					directStarter &&
						"gap-3 p-5 sm:p-6 [&>button:last-child]:size-11 [&>button:last-child]:top-1 [&>button:last-child]:right-1 [&>button:last-child]:grid [&>button:last-child]:place-items-center",
				)}
				style={{ width: "calc(100vw - 2rem)", maxWidth: directStarter ? "30rem" : "36rem" }}
			>
				<DialogHeader className="space-y-3 text-left">
					<span className="size-10 bg-white/5 text-violet-200 grid place-items-center rounded-xl">
						{modelProductKey ? (
							<ImageModelIcon productKey={modelProductKey} size={24} />
						) : (
							<SparklesIcon className="size-5" aria-hidden />
						)}
					</span>
					<DialogTitle className="leading-tight">{t("title")}</DialogTitle>
					<DialogDescription className="leading-6 text-[#bfb3cd]">
						{directStarter && modelLabel ? (
							<>
								{modelLabel} · {create("requiredCredits", { credits: requiredCredits })}
							</>
						) : modelLabel ? (
							t("modelDescription", { model: modelLabel })
						) : (
							t("description")
						)}
					</DialogDescription>
				</DialogHeader>
				{open && directStarter && (
					<StarterOfferLink
						requiredCredits={requiredCredits}
						onSelect={onStarter}
						disabled={busy}
					/>
				)}
				{open && onImagePass && (
					<SelectedImagePassOffer
						compact={Boolean(directStarter)}
						productKey={modelProductKey}
						skuKey={skuKey}
						outputFormat={outputFormat}
						onContinue={onImagePass}
						disabled={busy}
					/>
				)}
				{!directStarter && (
					<ul className="gap-2 text-sm grid grid-cols-2">
						{PAID_PLAN_IDS.map((plan) => {
							const values = planValues(plan);
							return (
								<li key={plan} className="border-white/10 bg-white/[0.035] p-3 rounded-xl border">
									<p className="font-semibold text-violet-200">{t(`planNames.${plan}`)}</p>
									<p className="mt-2 text-lg font-semibold sm:text-base tabular-nums">
										{t("monthlyCredits", values)}
									</p>
									<p className="mt-1 text-xs leading-5 text-[#bfb3cd]">
										{t("planDetails", values)}
									</p>
								</li>
							);
						})}
					</ul>
				)}
				<p className="text-xs leading-5 text-[#bfb3cd]">{t("description")}</p>
				{storageUnavailable && (
					<p className="text-sm text-destructive" role="alert">
						{t("storageUnavailable")}
					</p>
				)}
				<DialogFooter className="gap-2 sm:space-x-0">
					<Button
						type="button"
						className="min-h-11"
						variant="ghost"
						onClick={() => onOpenChange(false)}
					>
						{t("cancel")}
					</Button>
					<Button
						type="button"
						className="min-h-11"
						variant={directStarter ? "secondary" : "primary"}
						onClick={onContinue}
						disabled={busy}
					>
						{t("continue")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function planValues(planId: PaidPlanId) {
	const entitlement = getPlanEntitlement(planId);
	return {
		credits: entitlement.monthlyCredits,
		megabytes: Math.round(entitlement.maximumInputBytes / 1024 / 1024),
	};
}
