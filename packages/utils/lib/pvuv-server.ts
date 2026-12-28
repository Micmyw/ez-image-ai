import {
	type CAT_SCRIPT_STEPS,
	type CAT_TIKTOK_REFERENCES,
	type CatReference,
	PVUV_ORIGIN,
	PVUV_SITE,
	type PortraitAction,
	type PortraitLinkEntry,
	type ReferenceLookMode,
	type StarterActionName,
	type StarterEntry,
} from "./pvuv";

type PortraitEntry = PortraitLinkEntry | "homepage_popup" | "quick_start";
export type PortraitPvuvEvent =
	| {
			name:
				| "portrait_showcase_viewed"
				| `${"animal_twin" | "front_row"}_${PortraitAction | "preview_selected"}`
				| "front_row_confirm_clicked"
				| `hungry_cat_${PortraitAction | "confirm_clicked" | (typeof CAT_SCRIPT_STEPS)[number]}`;
	  }
	| { name: "hungry_cat_clicked"; props: { hungry_cat_entry: PortraitEntry } }
	| { name: "hungry_cat_reference_viewed"; props: { cat_display: CatReference } }
	| { name: "hungry_cat_reference_selected"; props: { cat_select: CatReference } }
	| { name: "hungry_cat_reference_error"; props: { cat_error: CatReference } }
	| { name: "hungry_cat_reference_opened"; props: { cat_open: CatReference } }
	| {
			name: "hungry_cat_tiktok_played";
			props: { cat_play: (typeof CAT_TIKTOK_REFERENCES)[number] };
	  }
	| { name: "hungry_cat_quality_selected"; props: { cat_quality: "768p" | "2k" } }
	| { name: "animal_twin_clicked"; props: { animal_twin_entry: PortraitEntry } }
	| { name: "front_row_clicked"; props: { front_row_entry: PortraitEntry } };

type PvuvEvent = { key: string; timestamp: number } & (
	| (PortraitPvuvEvent & { userId?: string; visitorId?: string })
	| { name: "signup"; userId: string; visitorId?: string }
	| { name: "purchase"; userId: string; revenue: number; currency: string }
	| { name: "image_result_visible"; userId?: string; visitorId?: string }
	| { name: StarterActionName; userId?: string; visitorId?: string }
	| {
			name: "starter_plan_viewed";
			userId?: string;
			visitorId?: string;
			props: { starter_view_entry: StarterEntry };
	  }
	| {
			name: "starter_plan_clicked";
			userId?: string;
			visitorId?: string;
			props: { starter_entry: StarterEntry };
	  }
	| {
			name: "photo_example_selected";
			userId?: string;
			visitorId?: string;
			props: {
				example: "product_background" | "portrait_lighting" | "watercolor";
				entry: "homepage" | "image_to_image" | "reference_image_editor";
			};
	  }
	| {
			name: "reference_look_applied";
			userId?: never;
			visitorId: string;
			props: { reference_mode: ReferenceLookMode };
	  }
	| {
			name: "result_version_selected";
			userId?: string;
			visitorId?: string;
			props: { version: "print" | "variation" };
	  }
);

type DeliveryReason =
	| "internal"
	| "authorization"
	| "http_rejected"
	| "temporary_http"
	| "timeout"
	| "transport"
	| "invalid_receipt"
	| "not_accepted";

type PvuvReceipt = { accepted?: number; duplicate?: number; unlinked?: number };

export function pvuvReportingEnabled() {
	return (
		!!process.env.PVUV_INGEST_TOKEN &&
		process.env.NEXT_PUBLIC_SAAS_URL?.replace(/\/$/, "") === PVUV_ORIGIN &&
		process.env.NODE_ENV !== "development" &&
		process.env.NODE_ENV !== "test"
	);
}

/** Only called after commit. The same account creation or settled charge always has the same event ID. */
export async function reportPvuvEvent(event: PvuvEvent): Promise<void> {
	if (!pvuvReportingEnabled()) return;
	if (event.userId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(event.userId)) return;
	if (!event.userId && (!("visitorId" in event) || !event.visitorId)) return;
	if (!Number.isSafeInteger(event.timestamp) || event.timestamp < Date.now() - 7 * 86_400_000)
		return;
	let reason: DeliveryReason = "internal";
	try {
		const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(event.key));
		const id = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join(
			"",
		);
		const body = JSON.stringify({
			events: [
				{
					name: event.name,
					user_id: event.userId,
					id,
					ts: event.timestamp,
					...("props" in event ? { props: event.props } : {}),
					...(event.name !== "purchase"
						? { visitor_id: event.visitorId }
						: {
								revenue: event.revenue,
								currency: event.currency,
							}),
				},
			],
		});
		for (let attempt = 0; attempt < 2; attempt++) {
			let stage: "transport" | "invalid_receipt" = "transport";
			let signal: AbortSignal | undefined;
			try {
				signal = AbortSignal.timeout(1500);
				const response = await fetch(`https://api.pvuv.ai/v1/sites/${PVUV_SITE}/events`, {
					method: "POST",
					// Workers can reject "error" before making the request.
					// Keep redirects unfollowed; the non-2xx branch rejects them.
					redirect: "manual",
					headers: {
						Authorization: `Bearer ${process.env.PVUV_INGEST_TOKEN}`,
						"Content-Type": "application/json",
					},
					body,
					signal,
				});
				if (response.ok) {
					stage = "invalid_receipt";
					const receipt = (await response.json()) as PvuvReceipt;
					if (receipt.duplicate === 1) return;
					if (receipt.accepted === 1) {
						if (receipt.unlinked === 1) {
							console.info("PVUV event accepted without visitor linkage", { event: event.name });
						}
						return;
					}
					reason = "not_accepted";
					break;
				}
				if (response.status < 500 && response.status !== 408) {
					reason =
						response.status === 401 || response.status === 403 ? "authorization" : "http_rejected";
					break;
				}
				reason = "temporary_http";
			} catch (error) {
				// An interrupted response may already have been accepted. Retry the identical body.
				reason =
					signal?.aborted || (error instanceof Error && error.name === "TimeoutError")
						? "timeout"
						: stage;
			}
		}
	} catch {
		/* Optional reporting never changes the business outcome. */
	}
	console.warn("PVUV event delivery unconfirmed", { event: event.name, reason });
}
