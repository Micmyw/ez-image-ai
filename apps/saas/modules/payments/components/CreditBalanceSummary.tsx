import { Button } from "@repo/ui/components/button";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";

import { StarterOfferLink } from "./StarterOfferLink";

export function CreditBalanceSummary({
	requiredCredits,
	availableCredits,
	onUpgrade,
	onStarter,
	rewardAction,
	oneTimeAction,
}: {
	requiredCredits: number;
	availableCredits?: string;
	onUpgrade?: () => void;
	onStarter?: () => boolean;
	rewardAction?: ReactNode;
	oneTimeAction?: ReactNode;
}) {
	const t = useTranslations("media.create");

	const available =
		availableCredits !== undefined && /^\d+$/.test(availableCredits)
			? Number(availableCredits)
			: NaN;
	const shortfall =
		Number.isSafeInteger(available) && Number.isSafeInteger(requiredCredits)
			? Math.max(0, requiredCredits - available)
			: 0;

	return (
		<div className="mt-3 space-y-2" data-test="credit-balance-summary">
			<div className="gap-x-3 gap-y-1 flex flex-wrap items-center justify-between">
				<div aria-live="polite" className="min-w-0 basis-40 flex-1 tabular-nums">
					{shortfall > 0 && (
						<p className="text-sm font-semibold" data-test="credit-shortfall">
							{t("creditShortfall", { count: shortfall })}
						</p>
					)}
					<div className="gap-x-3 text-xs leading-5 flex flex-wrap">
						<span>{t("requiredCredits", { credits: requiredCredits })}</span>
						{availableCredits !== undefined && (
							<span>{t("availableCredits", { credits: availableCredits })}</span>
						)}
					</div>
				</div>
				{rewardAction}
				{onUpgrade && (
					<Button
						type="button"
						className="min-h-11"
						size="sm"
						variant="secondary"
						onClick={onUpgrade}
					>
						{t("upgrade")}
					</Button>
				)}
			</div>
			{oneTimeAction}
			{onStarter && (
				<StarterOfferLink
					compact
					requiredCredits={requiredCredits}
					onSelect={onStarter}
					disabled={false}
				/>
			)}
		</div>
	);
}
