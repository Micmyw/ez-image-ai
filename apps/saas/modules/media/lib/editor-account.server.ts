import "server-only";
import { getSession } from "@auth/lib/server";
import { readCreditAccount } from "@repo/api/modules/media/lib/credit-account";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import { headers } from "next/headers";
import { cache } from "react";

// React scopes this to one server render. A failed display read leaves the
// private account query unseeded and cannot grant access to paid generation.
export const getEditorAccount = cache(async (withSidebar: boolean) => {
	const session = await getSession();
	if (!session || isAnonymousUser(session.user)) return null;
	try {
		// Mobile menus remain lazy. Device hints only select preloading, never access.
		const request = withSidebar ? await headers() : null;
		const desktop =
			request &&
			request.get("sec-ch-ua-mobile") !== "?1" &&
			!/Mobi|Android|iPad/i.test(request.get("user-agent") ?? "");
		const navigation = desktop ? await import("@repo/api/modules/video-v1/navigation") : undefined;
		const policy = navigation?.videoCatalogPolicy(session.user);
		const { video, ...snapshot } = await readCreditAccount(
			session.user,
			"editor",
			policy?.query.catalogKeys,
		);
		return {
			...snapshot,
			videoAvailability: policy && navigation?.editorVideoAvailability(policy, video),
		};
	} catch (error) {
		console.warn("editor_account_unavailable", error instanceof Error ? error.name : "unknown");
		return null;
	}
});
