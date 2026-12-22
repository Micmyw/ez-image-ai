"use client";

import { getPlanEntitlement } from "@repo/config/client";
import { ArrowRightIcon } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";

import { usePaymentAction } from "../hooks/use-payment-action";
import { useStarterEligibility } from "../hooks/use-starter-eligibility";
import { useStarterExposure } from "../hooks/use-starter-exposure";
import { trackStarterClick } from "../lib/conversion";

const starter = getPlanEntitlement("starter");
const monthly = starter.prices.find((price) => price.interval === "month");

export function StarterOfferLink({
	compact = false,
	requiredCredits,
	onSelect,
	disabled,
}: {
	requiredCredits: number;
	compact?: boolean;
	onSelect: () => boolean;
	disabled: boolean;
}) {
	if (
		!Number.isSafeInteger(requiredCredits) ||
		requiredCredits < 1 ||
		requiredCredits > starter.monthlyCredits
	)
		return null;
	return (
		<EditorOffer
			compact={compact}
			count={Math.floor(starter.monthlyCredits / requiredCredits)}
			onSelect={onSelect}
			disabled={disabled}
		/>
	);
}

function EditorOffer({
	compact,
	count,
	onSelect,
	disabled,
}: {
	count: number;
	compact: boolean;
	onSelect: () => boolean;
	disabled: boolean;
}) {
	const { owner, eligible } = useStarterEligibility();
	const payment = usePaymentAction();
	const t = useTranslations("pricing");
	const format = useFormatter();
	const blocked = disabled || Boolean(payment.action);
	const exposure = useStarterExposure("editor_offer", !blocked);
	if (!owner || !eligible || !monthly) return null;
	return (
		<button
			ref={exposure}
			type="button"
			data-test="editor-starter"
			disabled={blocked}
			onClick={(event) => {
				if (blocked || payment.getSnapshot()) return;
				trackStarterClick("editor_offer", event.currentTarget);
				onSelect();
			}}
			className="gap-2 px-3 py-2 text-sm leading-5 flex w-full items-center rounded-2xl border border-[#bfaaff]/35 bg-[#bfaaff]/10 text-left text-[#eee7ff] transition hover:border-[#cfbfff] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#d6c6ff] disabled:opacity-50"
		>
			<span className="min-w-0 flex-1">
				<strong className="font-semibold text-white block">
					{t("products.starter.title")} ·{" "}
					{format.number(monthly.amount, { style: "currency", currency: monthly.currency })}/
					{t("month", { count: 1 })}
				</strong>
				<span className="text-xs leading-5 block text-[#d5cbe5]">
					{t(compact ? "upgrade.editorAllowance" : "upgrade.atCurrentSettings", {
						credits: starter.monthlyCredits,
						count,
					})}
				</span>
			</span>
			<ArrowRightIcon className="size-5 shrink-0" aria-hidden />
		</button>
	);
}
