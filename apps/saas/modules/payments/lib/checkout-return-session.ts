import "server-only";
import { getSession } from "@auth/lib/server";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import {
	type CheckoutReturnPath,
	openCheckoutReturn,
	sealCheckoutReturn,
} from "@repo/auth/lib/checkout-return-ticket";
import { isPaidPlanId } from "@repo/config/client";
import { redirect } from "next/navigation";

import { sanitizeEditorReturnPath } from "./editor-upgrade";

type Query = Record<string, string | string[] | undefined>;

function checkoutQuery(path: CheckoutReturnPath, params: Query): URLSearchParams | null {
	const query = new URLSearchParams();
	const id = (value: Query[string]) =>
		typeof value === "string" && value.trim().length <= 128 ? value.trim() : "";
	if (path === "/checkout-return") {
		const plan = params.expectedPlanId;
		if (!isPaidPlanId(plan)) return null;
		query.set("expectedPlanId", plan);
		const intent = id(params.checkoutIntentId);
		if (params.checkoutIntentId !== undefined && !intent) return null;
		if (intent) query.set("checkoutIntentId", intent);
		if (params.organizationId !== undefined) {
			if (typeof params.organizationId !== "string" || params.organizationId.length > 128)
				return null;
			query.set("organizationId", params.organizationId);
		}
		if (typeof params.returnTo === "string")
			query.set("returnTo", sanitizeEditorReturnPath(params.returnTo));
	} else {
		const intent = id(params.intentId);
		if (!intent) return null;
		query.set("intentId", intent);
		const order = id(params.token);
		if (order) query.set("token", order);
	}
	if (params.approved === "1") query.set("approved", "1");
	return query;
}

export async function getCheckoutReturnParams(
	path: CheckoutReturnPath,
	params: Query,
): Promise<Query> {
	const session = await getSession();
	const registered = session && !isAnonymousUser(session.user);
	if (registered && params.resume === undefined) return params;

	const resume = params.resume;
	let query: URLSearchParams | null;
	if (resume === undefined) {
		query = checkoutQuery(path, params);
	} else {
		query =
			typeof resume === "string" && resume.length <= 4096
				? await openCheckoutReturn(path, resume)
				: null;
	}
	if (!query) redirect(registered ? "/pricing" : session ? "/try" : "/login");
	if (params.canceled !== undefined) {
		query.set("canceled", "1");
		query.delete("approved");
		query.delete("token");
	}
	if (registered) return Object.fromEntries(query);
	const ticket =
		typeof resume === "string" && params.canceled === undefined
			? resume
			: await sealCheckoutReturn(path, query);
	const redirectTo = `${path}?${new URLSearchParams({ resume: ticket })}`;
	redirect(`/login?${new URLSearchParams({ redirectTo })}`);
}
