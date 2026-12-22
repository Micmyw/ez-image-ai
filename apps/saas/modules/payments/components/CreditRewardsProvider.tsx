"use client";

import { GiftIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { createContext, useContext, useState, type ReactNode } from "react";

import styles from "./CreditRewardsProvider.module.css";

type Request = { ownerId: string; cost?: number };
const OpenRewards = createContext<((request: Request) => void) | null>(null);
const CreditRewardsDialog = dynamic(() =>
	import("./CreditRewardsDialog").then((m) => m.CreditRewardsDialog),
);

// Keep the dialog mounted when a successful claim removes its editor trigger.
export function CreditRewardsProvider({ children }: { children: ReactNode }) {
	const pathname = usePathname();
	const [selection, setSelection] = useState<(Request & { path: string }) | null>(null);
	if (selection && selection.path !== pathname) setSelection(null);
	return (
		<OpenRewards.Provider value={(request) => setSelection({ ...request, path: pathname })}>
			{children}
			{selection && selection.path === pathname && (
				<CreditRewardsDialog
					key={selection.ownerId}
					ownerId={selection.ownerId}
					cost={selection.cost}
					onClose={() => setSelection(null)}
				/>
			)}
		</OpenRewards.Provider>
	);
}

export function EarnCreditsButton({
	ownerId,
	cost,
	disabled,
}: {
	ownerId: string;
	cost?: number;
	disabled?: boolean;
}) {
	const open = useContext(OpenRewards);
	const t = useTranslations("studio.dailyCheckIn");
	if (!open) return null;
	const header = cost === undefined;
	return (
		<button
			type="button"
			aria-haspopup="dialog"
			aria-label={t("earn")}
			title={t("earn")}
			data-test={header ? "header-rewards" : "editor-rewards"}
			className={header ? styles.header : styles.shortfall}
			disabled={disabled}
			onClick={() => open({ ownerId, cost })}
		>
			<GiftIcon aria-hidden size={17} />
			<span>{t(header ? "shortEarn" : "earn")}</span>
		</button>
	);
}
