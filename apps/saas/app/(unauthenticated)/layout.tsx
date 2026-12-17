import { AuthProviders } from "@auth/components/AuthProviders";
import { sessionQueryKey } from "@auth/lib/api";
import { hasSessionCredentials } from "@repo/utils/auth-cookie";
import { AuthWrapper } from "@shared/components/AuthWrapper";
import { dehydrate, HydrationBoundary, QueryClient } from "@tanstack/react-query";
import { getMessages, getTranslations } from "next-intl/server";
import { headers } from "next/headers";
import type { PropsWithChildren } from "react";

export default async function AuthLayout({ children }: PropsWithChildren) {
	const [t, { auth }, request] = await Promise.all([getTranslations(), getMessages(), headers()]);

	const form = (
		<AuthProviders auth={auth}>
			<AuthWrapper
				variant="product"
				productCopy={{
					eyebrow: t("media.create.eyebrow"),
					title: t("media.create.title"),
					description: t("media.create.subtitle"),
					sequence: t("media.create.workspace.sequence"),
					privateLabel: t("media.create.workspace.private"),
				}}
			>
				{children}
			</AuthWrapper>
		</AuthProviders>
	);

	// This hint belongs only to an initial credential-free form document.
	// Keep all session reads after login and on client navigations.
	if (request.has("rsc") || request.has("next-router-state-tree") || hasSessionCredentials(request))
		return form;
	const empty = new QueryClient();
	empty.setQueryData(sessionQueryKey, null, { updatedAt: 0 });
	return <HydrationBoundary state={dehydrate(empty)}>{form}</HydrationBoundary>;
}
