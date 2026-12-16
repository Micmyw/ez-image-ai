import { AuthProviders } from "@auth/components/AuthProviders";
import { AuthWrapper } from "@shared/components/AuthWrapper";
import { getMessages, getTranslations } from "next-intl/server";
import type { PropsWithChildren } from "react";

export default async function AuthLayout({ children }: PropsWithChildren) {
	const [t, { auth }] = await Promise.all([getTranslations(), getMessages()]);

	return (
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
}
