"use client";

import { creditAccountQueryKey, creditAccountQueryOptions } from "@media/lib/credit-account-query";
import { getImageGenerationCredits } from "@repo/config/client";
import { orpc } from "@shared/lib/orpc-query-utils";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	CalendarCheckIcon,
	CheckIcon,
	ChevronDownIcon,
	GiftIcon,
	Loader2Icon,
	UsersIcon,
} from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";

import { rewardDays } from "../lib/rewards";
import { InviteRewards, RewardRules } from "./InviteRewards";

import styles from "./rewards.module.css";

export function DailyCheckInCard({
	ownerId,
	id,
	cost,
	expanded = false,
	compact = false,
}: {
	ownerId: string;
	id?: string;
	cost?: number;
	expanded?: boolean;
	compact?: boolean;
}) {
	const locale = useLocale();
	const [showInvites, setShowInvites] = useState(expanded);
	const balance = useQuery({
		...creditAccountQueryOptions(ownerId),
		enabled: !compact,
		staleTime: 15000,
		refetchOnWindowFocus: true,
	});
	const t = useTranslations("studio.dailyCheckIn");
	const studio = useTranslations("studio");
	const client = useQueryClient();
	const options = orpc.media.getDailyCheckIn.queryOptions({ input: { expectedOwnerId: ownerId } });
	const checkIn = useQuery({
		...options,
		staleTime: 0,
		refetchInterval: ({ state }) => {
			if (!state.data) return false;
			const untilReset = Date.parse(state.data.day + "T00:00:00Z") + 86_400_000 - Date.now();
			return untilReset > 0 ? untilReset + 250 : 60_000;
		},
	});
	const claim = useMutation(
		orpc.media.claimDailyCheckIn.mutationOptions({
			onSettled: async (result, error, { expectedOwnerId }) => {
				const queryKey = orpc.media.getDailyCheckIn.queryKey({ input: { expectedOwnerId } });
				// The claim returns the current UTC day's receipt, even on replay or
				// rollover. A lost response still needs both owner-bound reads.
				if (!error) {
					await client.cancelQueries({ queryKey, exact: true });
					client.setQueryData(queryKey, result);
				}
				await Promise.all([
					error && client.invalidateQueries({ queryKey, exact: true }),
					client.invalidateQueries({
						queryKey: creditAccountQueryKey(expectedOwnerId),
						exact: true,
					}),
				]);
			},
		}),
	);
	const status = checkIn.data;
	const target = cost ?? getImageGenerationCredits({ skuKey: "gpt-image-2-1k" });
	const available =
		balance.isError || !balance.data || !/^\d+$/.test(balance.data.spendableCredits)
			? null
			: BigInt(balance.data.spendableCredits);
	const gap = available !== null && available < BigInt(target) ? target - Number(available) : 0;
	const reset = status ? new Date(Date.parse(status.day + "T00:00:00Z") + 86_400_000) : null;
	const resetTime =
		reset &&
		new Intl.DateTimeFormat(locale, {
			hour: "numeric",
			minute: "2-digit",
			timeZoneName: "short",
		}).format(reset);
	const earned =
		claim.isSuccess &&
		claim.variables.expectedOwnerId === ownerId &&
		claim.data?.checkedIn &&
		claim.data.day === status?.day &&
		status?.checkedIn;
	const details = (
		<>
			{resetTime && <p>{t("schedule", { time: resetTime })}</p>}
			{available === 0n &&
				(status?.loginAllowance === "excluded" || status?.loginAllowance === "unverified") && (
					<p>{t(status.loginAllowance === "excluded" ? "excluded" : "unknown")}</p>
				)}
			{cost === undefined && available !== null && (
				<p>{gap > 0 ? t("gap", { credits: gap }) : t("enough", { credits: target })}</p>
			)}
		</>
	);
	return (
		<section
			id={id}
			aria-label={t("title")}
			className={styles.card}
			data-compact={compact || undefined}
		>
			{status ? (
				<>
					{!compact && available !== null && (
						<div
							className={styles.balance}
							aria-live="polite"
							data-edit-ready={(cost !== undefined && gap === 0) || undefined}
						>
							<strong data-earned={earned || undefined}>
								<span className={styles.coin} aria-hidden />
								{t("balance", { credits: new Intl.NumberFormat(locale).format(available) })}
							</strong>
							{cost !== undefined && (
								<p>
									{gap > 0 ? t("editGap", { credits: gap }) : t("editEnough", { credits: target })}
								</p>
							)}
							{earned && (
								<span className={styles.burst} aria-hidden>
									{Array.from({ length: status.rewardCredits }, (_, i) => (
										<span key={i} className={styles.coin} />
									))}
								</span>
							)}
						</div>
					)}
					<div className={styles.daily}>
						<div className={styles.row}>
							<h3>
								<CalendarCheckIcon size={17} aria-hidden />
								{t("title")}
							</h3>
							{status.streakDays > 0 && (
								<span className={styles.streak}>{t("streak", { days: status.streakDays })}</span>
							)}
						</div>
						{!compact && (
							<ol className={styles.days}>
								{rewardDays(status.streakDays, status.checkedIn).map(
									({ day, credits, today, claimed }) => (
										<li
											key={day}
											aria-current={today ? "date" : undefined}
											data-claimed={claimed || undefined}
										>
											<span>{today ? t("today") : t("day", { day })}</span>
											<strong>
												{claimed ? (
													<CheckIcon size={20} strokeWidth={2.7} aria-hidden />
												) : (
													<span className={styles.coin} aria-hidden />
												)}
												+{credits}
											</strong>
											<span className="sr-only">
												{t(claimed ? "claimed" : "dayCredits", { credits })}
											</span>
										</li>
									),
								)}
							</ol>
						)}
						<button
							type="button"
							className={styles.claim}
							disabled={status.checkedIn || claim.isPending || checkIn.isError}
							data-done={status.checkedIn || undefined}
							onClick={() => claim.mutate({ expectedOwnerId: ownerId, day: status.day })}
						>
							{status.checkedIn ? (
								<CheckIcon size={18} aria-hidden />
							) : claim.isPending ? (
								<Loader2Icon className="motion-safe:animate-spin" size={18} aria-hidden />
							) : (
								<GiftIcon size={18} aria-hidden />
							)}
							<span aria-live="polite">
								{t(status.checkedIn ? "claimed" : "claim", { credits: status.rewardCredits })}
							</span>
						</button>
						{claim.isError && !status.checkedIn && !checkIn.isError && (
							<p role="alert">{t("claimError")}</p>
						)}
					</div>
					{!compact && (
						<>
							{!expanded && (
								<button
									type="button"
									className={styles.expand}
									aria-expanded={showInvites}
									onClick={() => setShowInvites((value) => !value)}
								>
									<UsersIcon size={17} aria-hidden />
									{t("friends")}
									<ChevronDownIcon size={16} aria-hidden />
								</button>
							)}
							{showInvites ? (
								<InviteRewards key={ownerId} ownerId={ownerId}>
									{details}
								</InviteRewards>
							) : (
								<RewardRules>{details}</RewardRules>
							)}
						</>
					)}
				</>
			) : (
				!checkIn.isError && (
					<output className={styles.daily}>
						{status === null ? t("unavailable") : studio("loading")}
					</output>
				)
			)}
			{checkIn.isError && (
				<div className={styles.actions}>
					<p role="alert">{studio("error")}</p>
					<button
						type="button"
						disabled={checkIn.isFetching}
						onClick={() => void checkIn.refetch()}
					>
						{studio("retry")}
					</button>
				</div>
			)}
		</section>
	);
}
