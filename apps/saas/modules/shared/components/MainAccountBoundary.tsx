import { getOrganizationList, getSession } from "@auth/lib/server";
import { listPurchases } from "@payments/lib/server";
import { config as authConfig } from "@repo/auth/config";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import { EZPIC_PRODUCT_KEYS } from "@repo/config/client";
import { isLocale } from "@repo/i18n/config";
import { config as paymentsConfig } from "@repo/payments/config";
import { createPurchasesHelper } from "@repo/payments/lib/helper";
import { redirect } from "next/navigation";
import type { PropsWithChildren } from "react";
import { z } from "zod";

import { quickStartPromptKey } from "../../landing/lib/quick-start-ideas";

const mediaId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const editorParams = {
	authDraft: z.uuid(),
	resume: z.enum(["text", "workspace"]),
	upgrade: z.literal("complete"),
	model: z.enum(EZPIC_PRODUCT_KEYS),
	mode: z.enum(["image", "video"]),
	lang: z.string().refine(isLocale),
	example: z.string().refine((value) => Boolean(quickStartPromptKey(value))),
	asset: mediaId,
	reuseJob: mediaId,
	parentJob: mediaId,
	job: mediaId,
	videoJob: mediaId,
	resultVersion: z.enum(["variation", "print"]),
};

type EditorReturn = {
	path: "/" | "/create" | "/image-to-image" | "/reference-image-editor";
	params: Partial<Record<keyof typeof editorParams, unknown>>;
};

function onboardingDestination(editor?: EditorReturn) {
	if (!editor) return "/onboarding";
	const query = new URLSearchParams();
	for (const [key, schema] of Object.entries(editorParams)) {
		if (editor.path === "/reference-image-editor" && ["lang", "mode", "example"].includes(key))
			continue;
		const parsed = schema.safeParse(editor.params[key as keyof typeof editorParams]);
		if (parsed.success) query.set(key, parsed.data);
	}
	const destination = editor.path + (query.size ? "?" + query : "");
	return "/onboarding?" + new URLSearchParams({ redirectTo: destination });
}

export async function MainAccountBoundary({
	children,
	editor,
}: PropsWithChildren<{ editor?: EditorReturn }>) {
	const session = await getSession();

	if (!session) {
		redirect("/login");
	}
	if (isAnonymousUser(session.user)) {
		redirect("/try");
	}

	if (authConfig.users.enableOnboarding && !session.user.onboardingComplete) {
		redirect(onboardingDestination(editor));
	}

	const organizations =
		authConfig.organizations.enable &&
		(authConfig.organizations.requireOrganization || paymentsConfig.requireActiveSubscription)
			? await getOrganizationList()
			: [];

	if (authConfig.organizations.enable && authConfig.organizations.requireOrganization) {
		const organization =
			organizations.find((org) => org.id === session?.session.activeOrganizationId) ||
			organizations[0];

		if (!organization) {
			redirect("/new-organization");
		}
	}

	if (paymentsConfig.requireActiveSubscription) {
		const organizationId = authConfig.organizations.enable
			? session?.session.activeOrganizationId || organizations?.at(0)?.id
			: undefined;

		const purchases = await listPurchases(organizationId);

		const { activePlan } = createPurchasesHelper(purchases);

		if (!activePlan) {
			redirect("/choose-plan");
		}
	}

	return children;
}
