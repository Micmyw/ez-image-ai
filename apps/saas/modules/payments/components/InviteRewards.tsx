"use client";

import { creditAccountQueryKey } from "@media/lib/credit-account-query";
import { orpc } from "@shared/lib/orpc-query-utils";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	CheckIcon,
	ChevronDownIcon,
	CopyIcon,
	LinkIcon,
	RefreshCwIcon,
	Share2Icon,
	UsersIcon,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { safeInviteUrl } from "../lib/rewards";

import styles from "./rewards.module.css";

export function RewardRules({ children }: { children: ReactNode }) {
	const t = useTranslations("studio.dailyCheckIn");
	return (
		<details className={styles.rules}>
			<summary>
				{t("details")}
				<ChevronDownIcon size={15} aria-hidden />
			</summary>
			{children}
		</details>
	);
}

export function InviteRewards({ ownerId, children }: { ownerId: string; children: ReactNode }) {
	const t = useTranslations("studio.dailyCheckIn");
	const studio = useTranslations("studio");
	const client = useQueryClient();
	const options = orpc.media.getInviteRewards.queryOptions({ input: { expectedOwnerId: ownerId } });
	const progress = useQuery({ ...options, staleTime: 0, retry: 1, refetchOnWindowFocus: true });
	const create = useMutation(
		orpc.media.createInviteLink.mutationOptions({ retry: false, gcTime: 0 }),
	);
	const [feedback, setFeedback] = useState<"manual" | "copied" | null>(null);
	const field = useRef<HTMLInputElement>(null);
	const result = progress.data;
	const completed = result?.completed;
	const previous = useRef(completed);
	useEffect(() => {
		if (completed !== undefined && completed !== previous.current && completed > 0) {
			void client.invalidateQueries({ queryKey: creditAccountQueryKey(ownerId), exact: true });
		}
		previous.current = completed;
	}, [completed, client, ownerId]);
	const rules = (
		<RewardRules>
			{children}
			{result && result.limit > 0 && (
				<p>{t("inviteRules", { credits: result.rewardCredits, limit: result.limit })}</p>
			)}
		</RewardRules>
	);
	if (progress.isError)
		return (
			<>
				<div className={styles.actions}>
					<span role="alert">{t("inviteError")}</span>
					<button type="button" onClick={() => void progress.refetch()}>
						{studio("retry")}
					</button>
				</div>
				{rules}
			</>
		);
	if (progress.isPending)
		return (
			<>
				<output className={styles.invites}>{studio("loading")}</output>
				{rules}
			</>
		);
	if (!result || !result.limit || create.data === null) return rules;
	const link = create.data?.link ? safeInviteUrl(create.data.link, window.location.origin) : null;
	const atLimit = result.completed >= result.limit;
	const manual = () => {
		setFeedback("manual");
		field.current?.focus();
		field.current?.select();
	};
	const copy = async () => {
		if (!link) return;
		try {
			await navigator.clipboard.writeText(link);
			setFeedback("copied");
		} catch {
			manual();
		}
	};
	const share = async () => {
		if (!link) return;
		setFeedback(null);
		try {
			await navigator.share({ url: link });
		} catch (error) {
			if (!(error instanceof Error && error.name === "AbortError")) manual();
		}
	};
	return (
		<>
			<div className={styles.invites} data-clarity-mask="true">
				<div className={styles.row}>
					<h3>
						<UsersIcon size={17} aria-hidden />
						{t("friends")} <span className={styles.bonus}>+{result.rewardCredits}</span>
					</h3>
					<button
						className={styles.refresh}
						type="button"
						disabled={progress.isFetching}
						aria-label={t("refresh")}
						title={t("refresh")}
						onClick={() => void progress.refetch()}
					>
						<span>
							{result.completed}/{result.limit}
						</span>
						<RefreshCwIcon
							size={13}
							className={progress.isFetching ? "motion-safe:animate-spin" : undefined}
							aria-hidden
						/>
					</button>
				</div>
				<div className={styles.meter} aria-hidden>
					{Array.from({ length: result.limit }, (_, i) => (
						<span key={i} data-complete={i < result.completed || undefined} />
					))}
				</div>
				{atLimit ? (
					<output>{t("limit")}</output>
				) : (
					<>
						<p>{t("verifyHint")}</p>
						{link ? (
							<>
								<input
									className={styles.link}
									ref={field}
									type="text"
									value={link}
									readOnly
									aria-label={t("link")}
									onFocus={(e) => e.currentTarget.select()}
								/>
								<div className={styles.actions}>
									<button type="button" onClick={() => void copy()}>
										{feedback === "copied" ? (
											<CheckIcon size={16} aria-hidden />
										) : (
											<CopyIcon size={16} aria-hidden />
										)}
										<span aria-live="polite">{t(feedback === "copied" ? "copied" : "copy")}</span>
									</button>
									{typeof navigator.share === "function" && (
										<button type="button" onClick={() => void share()}>
											<Share2Icon size={16} aria-hidden />
											{t("share")}
										</button>
									)}
								</div>
								{feedback === "manual" && <output>{t("manual")}</output>}
							</>
						) : (
							<div className={styles.actions}>
								<button
									type="button"
									disabled={create.isPending}
									onClick={() => {
										create.mutate(
											{ expectedOwnerId: ownerId },
											{
												onSuccess: (data) => {
													// Keep the link out of the shared cache. Refresh counts when another friend joined.
													if (!data || data.completed !== completed) void progress.refetch();
												},
											},
										);
									}}
								>
									<LinkIcon size={16} aria-hidden />
									{create.isPending ? studio("loading") : t("createLink")}
								</button>
								{(create.isError || create.isSuccess) && <p role="alert">{t("inviteError")}</p>}
							</div>
						)}
					</>
				)}
			</div>
			{rules}
		</>
	);
}
