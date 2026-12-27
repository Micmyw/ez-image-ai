import { ORPCError } from "@orpc/server";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import { GENERATION_JOURNEY_OBSERVED } from "@repo/config/generation-journey";
import {
	growthExperimentVariant,
	isHomepageHeadlineExperiment,
} from "@repo/config/growth-experiments";
import { PORTRAIT_PACK_OBSERVED } from "@repo/config/portrait-packs";
import { recordGrowthObservations } from "@repo/database/analytics";
import { hasSessionCredentials } from "@repo/utils/auth-cookie";
import {
	firstTouchAttributionSchema,
	sanitizeFirstTouchAttribution,
} from "@repo/utils/lib/acquisition-attribution";
import { acquisitionSource, analyticsDevice } from "@repo/utils/lib/analytics-dimensions";
import {
	isAuthenticationAnalyticsPath,
	publicAnalyticsPath,
	sanitizeGrowthAnalyticsPath,
} from "@repo/utils/lib/analytics-page";
import { analyticsCookieValue, resolveAnalyticsPolicy } from "@repo/utils/lib/analytics-policy";
import { isImageObservation, MAX_IMAGE_OBSERVATIONS } from "@repo/utils/lib/conversion-transport";
import {
	growthAnalyticsEventSchema,
	containsSensitiveAnalyticsData,
} from "@repo/utils/lib/growth-analytics";
import {
	hasGrowthAnalyticsConsent,
	readGrowthAnalyticsSessionHash,
} from "@repo/utils/lib/growth-analytics-cookie";
import { isStarterEventName, pvuvVisitorId } from "@repo/utils/lib/pvuv";
import { reportPvuvEvent } from "@repo/utils/lib/pvuv-server";
import { z } from "zod";

import { publicProcedure } from "../../orpc/procedures";
import { growthDiagnosticProjection } from "./diagnostic-projection";
import { portraitEvent } from "./portrait-events";

export const ingestGrowthEvent = publicProcedure
	.route({
		method: "POST",
		path: "/analytics/events",
		tags: ["Analytics"],
		summary: "Record consented browser observations",
		description:
			"Allowlisted observations only. Identity, time and device are resolved on the server; never confirms payment.",
	})
	.input(
		z
			.object({
				observations: z
					.array(z.object({ id: z.uuid(), event: growthAnalyticsEventSchema }).strict())
					.min(1)
					.max(MAX_IMAGE_OBSERVATIONS),
				firstTouch: firstTouchAttributionSchema.optional(),
				path: z.string().max(256).nullable(),
			})
			.strict()
			.refine(({ observations, ...context }) => {
				const headerSize = JSON.stringify(context).length;
				return (
					new Set(observations.map(({ id }) => id)).size === observations.length &&
					observations.every((item) => JSON.stringify(item).length + headerSize <= 4096)
				);
			}),
	)
	.output(z.object({ accepted: z.boolean() }))
	.handler(async ({ input, context }) => {
		context.responseHeaders?.set("Cache-Control", "private, no-store");
		const origin = new URL(process.env.NEXT_PUBLIC_SAAS_URL || "http://localhost:3000").origin;
		if (context.headers.get("origin") !== origin) throw new ORPCError("FORBIDDEN");
		const cookie = context.headers.get("cookie") ?? "";
		if (
			/prefetch|prerender/i.test(
				`${context.headers.get("purpose") ?? ""} ${context.headers.get("sec-purpose") ?? ""}`,
			) ||
			context.headers.get("next-router-prefetch") === "1"
		)
			return { accepted: false };
		const sessionHash = readGrowthAnalyticsSessionHash(cookie);
		if (
			!sessionHash ||
			!resolveAnalyticsPolicy(context.headers).analyticsAllowed ||
			!hasGrowthAnalyticsConsent(cookie)
		)
			return { accepted: false };
		const agent = context.headers.get("user-agent") ?? "";
		if (/bot|spider|crawler|headless/i.test(agent)) return { accepted: false };

		const { observations } = input;
		const starterEntry =
			observations.length === 1 ? observations[0]?.event.properties.starterEntry : undefined;
		const path = input.path ? sanitizeGrowthAnalyticsPath(input.path, origin, starterEntry) : null;
		if (starterEntry && !path) return { accepted: false };
		const referenceEditor = path === "/reference-image-editor";
		const appliedReference = observations.some(
			({ event }) => event.name === "reference_look_applied",
		);
		if (appliedReference && (!referenceEditor || input.firstTouch || observations.length !== 1))
			return { accepted: false };
		// A decoded result and its view event may arrive in either order.
		// Never allow a group to fan out into multiple vendor reports.
		let report = observations.length === 1 ? observations[0] : undefined;
		const portrait = report && portraitEvent(report.event, path);
		if (
			portrait === false ||
			(portrait && ((input.path !== null && !path) || isAuthenticationAnalyticsPath(path)))
		)
			return { accepted: false };
		for (const item of observations) {
			const { event } = item;
			const { anonymousSessionHash, experiment, journey } = event.properties;
			if (observations.length > 1) {
				if (!isImageObservation(event)) throw new ORPCError("BAD_REQUEST");
				if (journey?.stage === "result_visible") {
					if (report) throw new ORPCError("BAD_REQUEST");
					report = item;
				}
			}
			if (
				(event.name === PORTRAIT_PACK_OBSERVED ||
					experiment?.experimentId === "editor-outfit-v1") &&
				analyticsCookieValue(cookie, "consent") !== "true"
			)
				return { accepted: false };
			if (sessionHash !== anonymousSessionHash || containsSensitiveAnalyticsData(event))
				throw new ORPCError("BAD_REQUEST");
			if (experiment && isHomepageHeadlineExperiment(experiment.experimentId) && input.path !== "/")
				return { accepted: false };
			if (
				experiment &&
				experiment.variant !== growthExperimentVariant(experiment.experimentId, sessionHash)
			)
				throw new ORPCError("BAD_REQUEST");
			if (journey?.stage === "auth_viewed" && !isAuthenticationAnalyticsPath(path))
				return { accepted: false };
			const entry = event.properties.starterEntry;
			if (entry === "create_pricing" && path !== "/create") return { accepted: false };
			if (entry === "pricing_page" && path !== "/pricing") return { accepted: false };
			if ((entry === "homepage_popup" || entry === "homepage_pricing") && path !== "/")
				return { accepted: false };
			if (event.name === "page_viewed" && (!path || !publicAnalyticsPath(new URL(path, origin))))
				return { accepted: false };
		}
		const firstTouch = sanitizeFirstTouchAttribution(input.firstTouch, origin);
		const session = hasSessionCredentials(context.headers)
			? await (await import("@repo/auth")).auth.api.getSession({ headers: context.headers })
			: null;
		const user = session?.user && !isAnonymousUser(session.user) ? session.user : null;
		const internal = user?.role === "admin" || Boolean(session?.session.impersonatedBy);
		const { accepted, inserted } = await recordGrowthObservations({
			sessionHash,
			userId: appliedReference ? null : (user?.id ?? null),
			internal,
			path,
			source: acquisitionSource(firstTouch),
			medium: firstTouch?.utmMedium ?? null,
			campaign: firstTouch?.utmCampaign ?? null,
			device: analyticsDevice(agent),
			observations: observations.map(({ id, event }) => ({
				id,
				name: event.name,
				productKind: event.properties.productKind ?? null,
				errorCategory: event.properties.errorCategory ?? null,
				diagnostics: growthDiagnosticProjection(event),
			})),
		});
		if (!accepted || internal || !report || !inserted.includes(report.id)) return { accepted };
		const { id, event } = report;
		const taskHash = event.properties.task_hash;
		const identity = { visitorId: pvuvVisitorId(cookie), userId: user?.id, timestamp: Date.now() };
		const homeWatercolor =
			path === "/" &&
			event.name === "homepage_idea_selected" &&
			event.properties.homepageIdea === "watercolor" &&
			event.properties.homepagePlacement === "showcase";
		const example = homeWatercolor
			? "watercolor"
			: (path === "/image-to-image" || referenceEditor) && event.name === "photo_example_selected"
				? event.properties.photoExample
				: undefined;
		if (portrait) {
			if (identity.visitorId || identity.userId)
				await reportPvuvEvent({ ...identity, key: id, ...portrait });
		} else if (
			event.name === GENERATION_JOURNEY_OBSERVED &&
			event.properties.journey?.stage === "result_visible" &&
			taskHash
		) {
			// Report a decoded, visible preview without exporting its URL, task ID or draft.
			await reportPvuvEvent({
				name: "image_result_visible",
				...identity,
				key: `result-visible:${taskHash}`,
			});
		} else if (isStarterEventName(event.name) && starterEntry) {
			// PVUV aggregates each property across event names. Keep click totals independent.
			const observation = { ...identity, key: id };
			if (event.name === "starter_plan_clicked")
				await reportPvuvEvent({
					...observation,
					name: event.name,
					props: { starter_entry: starterEntry },
				});
			else if (event.name === "starter_plan_viewed")
				await reportPvuvEvent({
					...observation,
					name: event.name,
					props: { starter_view_entry: starterEntry },
				});
			else await reportPvuvEvent({ ...observation, name: event.name });
		} else if (example) {
			await reportPvuvEvent({
				...identity,
				name: "photo_example_selected",
				key: id,
				props: {
					example,
					entry: homeWatercolor
						? "homepage"
						: referenceEditor
							? "reference_image_editor"
							: "image_to_image",
				},
			});
		} else if (
			event.name === "reference_look_applied" &&
			event.properties.referenceMode &&
			identity.visitorId
		) {
			await reportPvuvEvent({
				name: event.name,
				key: id,
				visitorId: identity.visitorId,
				timestamp: identity.timestamp,
				props: { reference_mode: event.properties.referenceMode },
			});
		} else if (event.name === "result_version_selected" && event.properties.resultVersion) {
			await reportPvuvEvent({
				...identity,
				name: "result_version_selected",
				key: id,
				props: { version: event.properties.resultVersion },
			});
		}
		return { accepted };
	});
