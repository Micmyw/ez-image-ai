"use client";

import { creditAccountQueryKey } from "@media/lib/credit-account-query";
import { Button } from "@repo/ui/components/button";
import { orpc } from "@shared/lib/orpc-query-utils";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarCheckIcon, CheckIcon } from "lucide-react";
import { useTranslations } from "next-intl";

export function DailyCheckInCard({ ownerId, id }: { ownerId: string; id?: string }) {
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
	return (
		<section
			id={id}
			aria-label={t("title")}
			className="space-y-3 scroll-mt-20 p-4 rounded-xl border border-border bg-card text-card-foreground"
		>
			<h3 className="gap-2 font-semibold flex items-center">
				<CalendarCheckIcon className="size-5 text-primary" aria-hidden />
				{t("title")}
			</h3>
			{status ? (
				<>
					<p className="text-sm text-muted-foreground">{t("rules")}</p>
					<div className="gap-3 flex flex-wrap items-center justify-between">
						<div className="text-sm" aria-live="polite">
							{status.streakDays > 0 && (
								<p className="font-medium">{t("streak", { days: status.streakDays })}</p>
							)}
							<p className="text-xs text-muted-foreground">{t("reset")}</p>
						</div>
						<Button
							type="button"
							variant={status.checkedIn ? "secondary" : "primary"}
							disabled={status.checkedIn}
							loading={claim.isPending && !status.checkedIn}
							onClick={() => claim.mutate({ expectedOwnerId: ownerId, day: status.day })}
						>
							{status.checkedIn && <CheckIcon aria-hidden className="size-4" />}
							{t(status.checkedIn ? "claimed" : "claim", { credits: status.rewardCredits })}
						</Button>
					</div>
					{claim.isError && !status.checkedIn && (
						<p role="alert" className="text-sm">
							{t("claimError")}
						</p>
					)}
				</>
			) : checkIn.isError ? (
				<div className="gap-3 text-sm flex flex-wrap items-center">
					<p role="alert">{studio("error")}</p>
					<Button type="button" onClick={() => void checkIn.refetch()}>
						{studio("retry")}
					</Button>
				</div>
			) : (
				<output className="text-sm block text-muted-foreground">
					{status === null ? t("unavailable") : studio("loading")}
				</output>
			)}
		</section>
	);
}
