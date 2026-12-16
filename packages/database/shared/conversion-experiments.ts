import { IMAGE_SKU_KEYS_BY_PRODUCT } from "@repo/config/client";
import {
	EXPERIMENT_CONVERSION_WINDOW_MS,
	GROWTH_EXPERIMENTS,
	growthExperimentVariant,
	isHomepageHeadlineExperiment,
	type GrowthExperimentId,
} from "@repo/config/growth-experiments";

import type { AdminAnalyticsFacts } from "./admin-analytics";
import type { ConversionEvent, ConversionJob } from "./conversion-funnel";
import { countBrowserImageReviews, emptyImageReviews } from "./headline-image-reviews";

function groupBy<T, K>(items: readonly T[], key: (item: T) => K) {
	const groups = new Map<K, T[]>();
	for (const item of items) {
		const id = key(item);
		const group = groups.get(id) ?? [];
		group.push(item);
		groups.set(id, group);
	}
	return groups;
}

/** Browser observations establish exposure, never payment. Payment uses an exact persisted checkout. */
export function buildConversionExperiments(
	facts: AdminAnalyticsFacts,
	allEvents: ConversionEvent[],
	from: Date,
	to: Date,
	filter: { source?: string; device?: string },
	jobs: readonly ConversionJob[] = [],
) {
	const customers = new Set(
		facts.users
			.filter((u) => !u.isAnonymous && !u.legacyGuest && u.role !== "admin")
			.map((u) => u.id),
	);
	const excluded = new Set(
		allEvents
			.filter((e) => e.internal || (e.userId && !customers.has(e.userId)))
			.map((e) => e.sessionHash),
	);
	const events = allEvents.filter((e) => e.createdAt < to && !excluded.has(e.sessionHash));
	const eventsByBrowser = groupBy(events, (e) => e.sessionHash);
	const checkoutsByUser = groupBy(facts.checkouts, (c) => c.userId);
	const registeredAt = new Map(facts.users.map((user) => [user.id, user.createdAt]));
	const paymentsByCheckout = groupBy(facts.payments, (p) => p.checkoutIntentId);
	const imageJobsByUser = groupBy(
		jobs.filter((job) => Object.hasOwn(IMAGE_SKU_KEYS_BY_PRODUCT, job.productKey)),
		(job) => job.userId,
	);
	const accounts = new Map<string, Set<string>>();
	const jobsByAdmission = new Map<string, ConversionJob>();
	for (const job of jobs)
		if (job.admissionEventId && Object.hasOwn(IMAGE_SKU_KEYS_BY_PRODUCT, job.productKey))
			jobsByAdmission.set(job.admissionEventId, job);
	for (const e of events)
		if (e.userId) {
			const ids = accounts.get(e.sessionHash) ?? new Set<string>();
			ids.add(e.userId);
			accounts.set(e.sessionHash, ids);
		}
	return (Object.keys(GROWTH_EXPERIMENTS) as GrowthExperimentId[]).map((experimentId) => {
		const exposures = new Map<string, ConversionEvent>();
		for (const event of events) {
			if (
				!["experiment_exposed", "experiment_clicked"].includes(event.name) ||
				event.diagnostics?.experimentId !== experimentId ||
				event.diagnostics.variant !== growthExperimentVariant(experimentId, event.sessionHash)
			)
				continue;
			const previous = exposures.get(event.sessionHash);
			if (!previous || event.createdAt < previous.createdAt)
				exposures.set(event.sessionHash, event);
		}
		const browsersByUser = new Map<string, Set<string>>();
		for (const hash of exposures.keys())
			for (const id of accounts.get(hash) ?? []) {
				const browsers = browsersByUser.get(id) ?? new Set<string>();
				browsers.add(hash);
				browsersByUser.set(id, browsers);
			}
		return {
			experimentId,
			windowDays: 7,
			variants: GROWTH_EXPERIMENTS[experimentId].map((variant) => {
				const row = {
					variant,
					exposed: 0,
					clicked: 0,
					purchaseClicked: 0,
					imageSubmitters: 0,
					imageCreators: 0,
					linked: 0,
					ambiguous: 0,
					checkouts: 0,
					paid: 0,
					mature: 0,
					maturePaid: 0,
					matureNewAccounts: 0,
					matureNewPayers: 0,
					...(isHomepageHeadlineExperiment(experimentId) ? { nsfw: emptyImageReviews() } : {}),
				};
				for (const [hash, exposure] of exposures) {
					if (
						exposure.createdAt < from ||
						exposure.diagnostics?.variant !== variant ||
						(filter.source && (exposure.source ?? "unknown") !== filter.source) ||
						(filter.device && exposure.device !== filter.device)
					)
						continue;
					row.exposed++;
					const until = exposure.createdAt.getTime() + EXPERIMENT_CONVERSION_WINDOW_MS;
					const mature = until <= to.getTime();
					if (mature) row.mature++;
					const after = (date: Date) =>
						date >= exposure.createdAt && date.getTime() < until && date < to;
					const browserEvents = (eventsByBrowser.get(hash) ?? []).filter((e) => after(e.createdAt));
					if (
						browserEvents.some(
							(e) =>
								e.name === "experiment_clicked" &&
								e.diagnostics?.experimentId === experimentId &&
								e.diagnostics.variant === variant,
						)
					)
						row.clicked++;
					if (browserEvents.some((e) => e.name === "purchase_clicked")) row.purchaseClicked++;
					const ids = [...(accounts.get(hash) ?? [])];
					if (ids.length > 1 || (ids[0] && (browsersByUser.get(ids[0])?.size ?? 0) > 1)) {
						row.ambiguous++;
						continue;
					}
					if (row.nsfw) countBrowserImageReviews(row.nsfw, browserEvents, jobsByAdmission, after);
					const userId = ids[0];
					// A server-resolved account observation must exist within this conversion window.
					if (!userId || !browserEvents.some((e) => e.userId === userId)) continue;
					row.linked++;
					const imageJobs = (imageJobsByUser.get(userId) ?? []).filter((job) =>
						after(job.createdAt),
					);
					if (imageJobs.length) row.imageSubmitters++;
					if (
						imageJobs.some(
							(job) => job.status === "SUCCEEDED" && job.terminalAt && after(job.terminalAt),
						)
					)
						row.imageCreators++;
					const checkouts = (checkoutsByUser.get(userId) ?? []).filter((c) => after(c.createdAt));
					if (checkouts.length) row.checkouts++;
					const paidInWindow = (start: Date, end: number) =>
						(checkoutsByUser.get(userId) ?? []).some(
							(checkout) =>
								checkout.createdAt >= start &&
								checkout.createdAt.getTime() < end &&
								(paymentsByCheckout.get(checkout.id) ?? []).some((p) => {
									return (
										p.userId === userId &&
										p.ownerType === checkout.ownerType &&
										p.ownerId === checkout.ownerId &&
										p.environment === "production" &&
										p.evidence === "verified" &&
										p.renewal === false &&
										p.amountMicros !== null &&
										p.amountMicros > 0n &&
										p.paidAt &&
										p.paidAt.getTime() < end &&
										p.paidAt >= checkout.createdAt
									);
								}),
						);
					if (paidInWindow(exposure.createdAt, Math.min(until, to.getTime()))) {
						row.paid++;
						if (mature) row.maturePaid++;
					}
					const joined = registeredAt.get(userId);
					if (isHomepageHeadlineExperiment(experimentId) && joined && after(joined)) {
						const end = joined.getTime() + EXPERIMENT_CONVERSION_WINDOW_MS;
						if (end <= to.getTime()) {
							row.matureNewAccounts++;
							if (paidInWindow(joined, end)) row.matureNewPayers++;
						}
					}
				}
				return row;
			}),
		};
	});
}
