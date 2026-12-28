import { isLocale } from "@repo/i18n/config";
import { type NextRequest, NextResponse } from "next/server";

import { publicPageIndexing } from "./modules/public-content/lib/indexing";

export function proxy(request: NextRequest) {
	if (/^\/video(?:\/|$)/.test(request.nextUrl.pathname)) {
		// Authenticated workspace routes keep account locale-cookie behavior.
		const response = NextResponse.next();
		response.headers.set("X-Robots-Tag", "noindex, nofollow");
		return response;
	}
	// Legacy recipe routes resolve through Blog publication checks in their handler.
	const headers = new Headers(request.headers);
	// Bare public URLs stay English; translated pages have explicit canonical
	// language views. Account cookies stay independent from public URL language.
	const requested = request.nextUrl.searchParams.get("lang");
	const locale =
		request.nextUrl.pathname !== "/reference-image-editor" && isLocale(requested)
			? requested
			: "en";
	headers.set("X-NEXT-INTL-LOCALE", locale);
	const response = NextResponse.next({ request: { headers } });
	const search = Object.fromEntries(
		[...request.nextUrl.searchParams.keys()].map((key) => [
			key,
			request.nextUrl.searchParams.getAll(key),
		]),
	);
	const policy = publicPageIndexing(request.nextUrl.pathname, search);
	if (request.nextUrl.pathname === "/image-pass") {
		response.headers.set("X-Robots-Tag", "noindex, nofollow");
		return response;
	}
	if (!policy.index)
		response.headers.set("X-Robots-Tag", `noindex, ${policy.follow ? "follow" : "nofollow"}`);
	if (request.nextUrl.pathname.startsWith("/effects-preview/"))
		response.headers.set("X-Robots-Tag", "noindex, nofollow");
	return response;
}

export const config = {
	matcher: [
		"/",
		"/create",
		"/video/:path*",
		"/video-effects/:path*",
		"/video-templates/:path*",
		"/examples",
		"/effects/:path*",
		"/effects-preview/:path*",
		"/image-to-image",
		"/reference-image-editor",
		"/compress-image",
		"/blur-image",
		"/heic-to-jpg",
		"/image-pass",
		"/photo-to-coloring-page",
		"/photo-to-figurine",
		"/what-animal-do-i-look-like-ai",
		"/fashion-show-front-row-ai",
		"/hungry-cat-at-5-am-ai",
		"/portrait-packs",
		"/christmas-wallpaper",
		"/gta-6-wallpaper",
		"/gta-loading-screen-generator",
		"/gpt-image-2-6",
		"/gpt-image-2-6-flare",
		"/gpt-image-2-6-sunburst",
		"/minimax-h3-image",
		"/seedream-5-5",
		"/nano-banana-3",
		"/magi-2",
		"/seedance-2-6",
		"/happywan",
		"/ai-svg-generator",
		"/ai-gif-generator",
		"/models/:path*",
		"/pricing",
		"/privacy",
		"/terms",
		"/blog/:path*",
		"/changelog",
		"/contact",
		"/docs/:path*",
	],
};
