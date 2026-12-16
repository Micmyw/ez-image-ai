import { HOMEPAGE_HEADLINE_EXPERIMENTS } from "@repo/config/growth-experiments";

/** Remove only the known optional vendor cookies, including parent-domain variants. */
export function clearVendorAnalyticsCookies(browser: Window) {
	const names = browser.document.cookie
		.split(";")
		.map((part) => part.trim().split("=")[0]!)
		.filter(
			(name) =>
				/^_ga(?:_|$)|^_pv_(?:id|sid|ft|uid|c|v|t)$/.test(name) || ["_clck", "_clsk"].includes(name),
		);
	try {
		browser.localStorage.removeItem("_pv_id");
		for (const id of Object.keys(HOMEPAGE_HEADLINE_EXPERIMENTS))
			browser.localStorage.removeItem("pvuv.exp." + id);
	} catch {
		/* Storage may be unavailable. */
	}
	const labels = browser.location.hostname.split(".");
	for (const name of names) {
		const expired = `${name}=; Path=/; Max-Age=0; SameSite=Lax`;
		browser.document.cookie = expired;
		for (let i = 0; i < labels.length - 1; i++)
			browser.document.cookie = `${expired}; Domain=.${labels.slice(i).join(".")}`;
	}
}
