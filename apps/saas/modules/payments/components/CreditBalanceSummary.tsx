import { Button } from "@repo/ui/components/button";
import { useTranslations } from "next-intl";

import { StarterOfferLink } from "./StarterOfferLink";

export function CreditBalanceSummary({
	requiredCredits,
	availableCredits,
	onUpgrade,
	onStarter,
}: {
	requiredCredits: number;
	availableCredits?: string;
	onUpgrade?: () => void;
	onStarter?: () => boolean;
}) {
	const t = useTranslations("media.create");

	return (
		<div className="mt-3 space-y-3">
			<div className="gap-3 flex flex-wrap items-center justify-between">
				<div className="text-sm">
					<p>{t("requiredCredits", { credits: requiredCredits })}</p>
					{availableCredits !== undefined && (
						<p>{t("availableCredits", { credits: availableCredits })}</p>
					)}
				</div>
				{onUpgrade && (
					<Button type="button" size="sm" variant="secondary" onClick={onUpgrade}>
						{t("upgrade")}
					</Button>
				)}
			</div>
			{onStarter && (
				<StarterOfferLink requiredCredits={requiredCredits} onSelect={onStarter} disabled={false} />
			)}
		</div>
	);
}
