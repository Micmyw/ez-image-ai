import { Button } from "@repo/ui/components/button";
import { ImagesIcon, Layers3Icon } from "lucide-react";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";

import { StarterOfferLink } from "./StarterOfferLink";

import styles from "./CreditBalanceSummary.module.css";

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
		<div className={styles.summary} data-test="credit-balance-summary">
			<div className={styles.header}>
				<div aria-live="polite" aria-atomic="true" className={styles.balance}>
					{shortfall > 0 && (
						<>
							<strong data-test="credit-shortfall">
								{t("creditShortfall", { count: shortfall })}
							</strong>
							<div className={styles.progress} aria-hidden="true">
								<span className={styles.track}>
									<span style={{ width: `${(available / requiredCredits) * 100}%` }} />
								</span>
								<span>
									{available} / {requiredCredits}
								</span>
							</div>
						</>
					)}
					<div className={shortfall > 0 ? "sr-only" : styles.amounts}>
						<span>{t("requiredCredits", { credits: requiredCredits })}</span>{" "}
						{availableCredits !== undefined && (
							<span>{t("availableCredits", { credits: availableCredits })}</span>
						)}
					</div>
				</div>
				<div className={styles.actions}>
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
			</div>
			{oneTimeAction && (
				<div className={styles.offer}>
					{oneTimeAction}
					<ImagesIcon className={styles.icon} aria-hidden />
				</div>
			)}
			{onStarter && (
				<div className={styles.offer}>
					<StarterOfferLink
						compact
						requiredCredits={requiredCredits}
						onSelect={onStarter}
						disabled={false}
					/>
					<Layers3Icon className={styles.icon} aria-hidden />
				</div>
			)}
		</div>
	);
}
