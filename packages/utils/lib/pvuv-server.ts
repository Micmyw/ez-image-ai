import { PVUV_ORIGIN, PVUV_SITE } from "./pvuv";

type PvuvEvent = { userId: string; key: string; timestamp: number } & (
	| { name: "signup"; visitorId?: string }
	| { name: "purchase"; revenue: number; currency: string }
);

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
	if (!pvuvReportingEnabled() || !/^[A-Za-z0-9_-]{1,128}$/.test(event.userId)) return;
	if (!Number.isSafeInteger(event.timestamp) || event.timestamp < Date.now() - 7 * 86_400_000)
		return;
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
					...(event.name === "signup"
						? { visitor_id: event.visitorId }
						: {
								revenue: event.revenue,
								currency: event.currency,
							}),
				},
			],
		});
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const response = await fetch(`https://api.pvuv.ai/v1/sites/${PVUV_SITE}/events`, {
					method: "POST",
					redirect: "error",
					headers: {
						Authorization: `Bearer ${process.env.PVUV_INGEST_TOKEN}`,
						"Content-Type": "application/json",
					},
					body,
					signal: AbortSignal.timeout(1500),
				});
				if (response.ok) {
					const receipt = (await response.json()) as { accepted?: number; duplicate?: number };
					if (receipt.accepted === 1 || receipt.duplicate === 1) return;
					break;
				}
				if (response.status < 500 && response.status !== 408) break;
			} catch {
				// An interrupted response may already have been accepted. Retry the identical body.
			}
		}
	} catch {
		/* Optional reporting never changes the business outcome. */
	}
	console.warn("PVUV event delivery unconfirmed", { event: event.name });
}
