import {
	GENERATION_JOURNEY_CONFIRMED,
	GENERATION_JOURNEY_OBSERVED,
	generationJourneyConfirmationSchema,
	generationJourneyObservationSchema,
} from "@repo/config/generation-journey";

import type { ConversionEvent, ConversionJob } from "./conversion-funnel";

const counts = () => ({ triggered: 0, clear: 0, unknown: 0 });

export function emptyImageReviews() {
	return { browsers: counts(), attempts: counts() };
}

/** Called once per eligible exposed browser. Never join a guest by account, IP or timing. */
export function countBrowserImageReviews(
	totals: ReturnType<typeof emptyImageReviews>,
	events: readonly ConversionEvent[],
	jobsByAdmission: ReadonlyMap<string, ConversionJob>,
	inWindow: (date: Date) => boolean,
) {
	const clicks = new Map<string, string>();
	const rejected = new Map<string, string>();
	const admissions = new Map<string, Set<string>>();
	const conflicts = new Set<string>();
	for (const event of events) {
		if (event.name === GENERATION_JOURNEY_OBSERVED) {
			const parsed = generationJourneyObservationSchema.safeParse(event.diagnostics);
			if (!parsed.success) continue;
			const { actionRef, publicModel, stage, reason } = parsed.data;
			if (!actionRef || !publicModel) continue;
			if (stage === "generate_clicked") {
				if (clicks.has(actionRef) && clicks.get(actionRef) !== publicModel)
					conflicts.add(actionRef);
				clicks.set(actionRef, publicModel);
			} else if (stage === "generation_failed_observed" && reason === "nsfw_rejected") {
				rejected.set(actionRef, publicModel);
			}
		} else if (event.name === GENERATION_JOURNEY_CONFIRMED) {
			const parsed = generationJourneyConfirmationSchema.safeParse(event.diagnostics);
			if (!parsed.success) continue;
			const { stage, actionRef, entityHash, jobHash } = parsed.data;
			if (
				stage !== "job_admitted" ||
				!actionRef ||
				!jobHash ||
				event.id !== `journey:v1:job_admitted:${entityHash}`
			)
				continue;
			const ids = admissions.get(actionRef) ?? new Set<string>();
			ids.add(event.id);
			admissions.set(actionRef, ids);
		}
	}
	if (!clicks.size) return;
	let browser: keyof typeof totals.browsers = "clear";
	for (const [ref, model] of clicks) {
		const ids = admissions.get(ref);
		const job = ids?.size === 1 ? jobsByAdmission.get([...ids][0]!) : undefined;
		let result: keyof typeof totals.attempts = "unknown";
		if (!conflicts.has(ref)) {
			// Reused prompt refusals can be presented at Generate without creating a job.
			if (!ids && rejected.get(ref) === model) result = "triggered";
			if (
				job &&
				job.productKey === model &&
				inWindow(job.createdAt) &&
				job.terminalAt &&
				inWindow(job.terminalAt)
			) {
				if (job.nsfwRejected === true) result = "triggered";
				else if (job.status === "SUCCEEDED" && !job.inputRejected && !rejected.has(ref))
					result = "clear";
			}
		}
		totals.attempts[result]++;
		if (result === "triggered" || browser === "clear") browser = result;
	}
	totals.browsers[browser]++;
}
