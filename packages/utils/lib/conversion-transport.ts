import { sanitizeFirstTouchAttribution } from "./acquisition-attribution";
import { growthAnalyticsPath } from "./analytics-page";
import { captureConversionEntry } from "./conversion-entry";
import type { GrowthAnalyticsEvent, GrowthAnalyticsEventName } from "./growth-analytics";
import { growthConsentRevision } from "./growth-analytics-browser";
import {
	hasGrowthAnalyticsConsent,
	readGrowthAnalyticsSessionHash,
} from "./growth-analytics-cookie";

export const MAX_IMAGE_OBSERVATIONS = 12;
const imageEvents = new Set<GrowthAnalyticsEventName>([
	"source_upload_started",
	"source_upload_completed",
	"marketing_draft_created",
	"public_image_tool_observed",
	"editor_quote_created",
	"editor_generation_confirmed",
	"editor_generation_succeeded",
	"editor_generation_failed",
	"guest_generation_admitted",
	"guest_result_ready",
	"guest_result_viewed",
	"result_viewed",
]);
const imageStages = new Set([
	"source_selected",
	"upload_started",
	"upload_completed",
	"upload_failed",
	"generate_clicked",
	"guest_draft_submit_started",
	"guest_generation_rpc_started",
	"quote_observed",
	"job_admitted_observed",
	"generation_failed_observed",
	"result_visible",
]);

export function isImageObservation(event: GrowthAnalyticsEvent) {
	return (
		imageEvents.has(event.name) ||
		imageStages.has(event.properties.journey?.stage ?? "") ||
		(event.properties.generation?.mediaKind === "image" &&
			(event.name === "generation_input_observed" || event.name === "generation_action_observed"))
	);
}

function readAttribution(cookie: string) {
	let firstTouch = captureConversionEntry();
	try {
		const value = cookie
			.split(";")
			.map((part) => part.trim())
			.find((part) => part.startsWith("ezimage_first_touch="))
			?.split("=")
			.slice(1)
			.join("=");
		if (value)
			firstTouch =
				sanitizeFirstTouchAttribution(
					JSON.parse(decodeURIComponent(value)),
					window.location.origin,
				) ?? firstTouch;
	} catch {
		/* Optional cookies can be unavailable. */
	}
	return firstTouch;
}

type Observation = { id: string; event: GrowthAnalyticsEvent };
type Envelope = {
	path: string | null;
	firstTouch: ReturnType<typeof readAttribution>;
	observations: Observation[];
};

async function send(body: Envelope) {
	const response = await fetch("/api/analytics/events", {
		method: "POST",
		credentials: "same-origin",
		// Never attach the raw page URL (including private query values) to analytics.
		// Keep the same-origin POST Origin header for the server's origin check.
		referrer: "",
		keepalive: true,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	if (!response.ok || (await response.json())?.accepted !== true)
		throw new Error("ANALYTICS_OBSERVATION_NOT_ACCEPTED");
}

// A single in-memory group shares one receipt. No retries or persistent queue.
// Keep the deadline anchored to the first event, including during continuous editing.
let pending: ReturnType<typeof collect> | undefined;

function collect(path: string | null, sessionHash: string, cookie: string) {
	const revision = growthConsentRevision();
	const body: Envelope = { path, firstTouch: readAttribution(cookie), observations: [] };
	let flush!: () => void;
	const receipt = new Promise<void>((resolve, reject) => {
		const onHidden = () => {
			if (document.visibilityState === "hidden") flush();
		};
		const timer = setTimeout(() => flush(), 500);
		flush = () => {
			if (pending?.body !== body) return;
			pending = undefined;
			clearTimeout(timer);
			window.removeEventListener("pagehide", flush);
			document.removeEventListener("visibilitychange", onHidden);
			const current = document.cookie;
			if (
				revision !== growthConsentRevision() ||
				!hasGrowthAnalyticsConsent(current) ||
				readGrowthAnalyticsSessionHash(current) !== sessionHash
			) {
				reject(new Error("ANALYTICS_OBSERVATION_NOT_ACCEPTED"));
				return;
			}
			void send(body).then(resolve, reject);
		};
		window.addEventListener("pagehide", flush);
		document.addEventListener("visibilitychange", onHidden);
	});
	return { body, sessionHash, revision, flush, receipt };
}

export async function sendFirstPartyGrowthEvent(event: GrowthAnalyticsEvent): Promise<void> {
	if (typeof window === "undefined") return;
	const cookie = document.cookie;
	if (!hasGrowthAnalyticsConsent(cookie)) return;
	const sessionHash = readGrowthAnalyticsSessionHash(cookie);
	if (!sessionHash || sessionHash !== event.properties.anonymousSessionHash) return;
	const path = growthAnalyticsPath(new URL(window.location.href), event.properties.starterEntry);
	const entry = { id: crypto.randomUUID(), event };
	// An applied local suggestion carries no previous landing, referrer or campaign.
	if (event.name === "reference_look_applied") {
		if (path !== "/reference-image-editor") return;
		return send({ path, firstTouch: undefined, observations: [entry] });
	}
	if (!isImageObservation(event) || document.visibilityState === "hidden")
		return send({ path, firstTouch: readAttribution(cookie), observations: [entry] });

	if (
		pending &&
		(pending.sessionHash !== sessionHash ||
			pending.revision !== growthConsentRevision() ||
			pending.body.path !== path ||
			(event.properties.journey?.stage === "result_visible" &&
				pending.body.observations.some(
					({ event }) => event.properties.journey?.stage === "result_visible",
				)))
	)
		pending.flush();
	const group = (pending ??= collect(path, sessionHash, cookie));
	group.body.observations.push(entry);
	if (group.body.observations.length === MAX_IMAGE_OBSERVATIONS) group.flush();
	return group.receipt;
}
