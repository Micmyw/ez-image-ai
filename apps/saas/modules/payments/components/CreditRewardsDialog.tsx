"use client";

import { useSessionQuery } from "@auth/lib/api";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@repo/ui/components/dialog";
import { ArrowLeftIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useRef } from "react";

import { DailyCheckInCard } from "./DailyCheckInCard";
import { RewardGift } from "./RewardGift";

import styles from "./rewards.module.css";

export function CreditRewardsDialog({
	ownerId,
	cost,
	onClose,
}: {
	ownerId: string;
	cost?: number;
	onClose: () => void;
}) {
	const t = useTranslations("studio");
	const session = useSessionQuery();
	const user = session.data?.user;
	const active = session.isSuccess && user?.id === ownerId && !user.isAnonymous;
	const heading = useRef<HTMLHeadingElement>(null);
	useEffect(() => {
		if (!active && !session.isPending) onClose();
	}, [active, session.isPending, onClose]);
	if (!active) return null;
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent
				initialFocus={heading}
				className={`studio-theme ${styles.dialog}`}
				closeLabel={t("closePanel")}
				overlayProps={{ className: "bg-black/70 backdrop-blur-sm" }}
			>
				<DialogTitle ref={heading} tabIndex={-1} className={styles.heading}>
					{t("dailyCheckIn.earn")}
				</DialogTitle>
				<RewardGift className={styles.gift} />
				<DialogDescription className="sr-only">{t("dailyCheckIn.description")}</DialogDescription>
				<DailyCheckInCard ownerId={ownerId} cost={cost} expanded />
				{cost !== undefined && (
					<button className={styles.back} type="button" onClick={onClose}>
						<ArrowLeftIcon size={16} aria-hidden />
						{t("dailyCheckIn.back")}
					</button>
				)}
			</DialogContent>
		</Dialog>
	);
}
