import { publicAnalyticsPath } from "@repo/utils/lib/analytics-page";

import { publicPageUpdates } from "../../../content/page-updates";
import { PUBLIC_PAGE_LANGUAGES } from "../../public-content/lib/indexing";

const publicLandings = new Set<string>([
	...publicPageUpdates.map((entry) => entry.path),
	...Object.keys(PUBLIC_PAGE_LANGUAGES),
]);

/** Paths only. The caller must still validate the origin and filter all query values. */
export function isPublicAnalyticsLanding(url: URL) {
	return (
		publicLandings.has(url.pathname.replace(/\/$/, "") || "/") || Boolean(publicAnalyticsPath(url))
	);
}
