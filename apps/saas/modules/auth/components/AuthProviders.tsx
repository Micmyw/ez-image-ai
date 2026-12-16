"use client";

import type { UnifiedAppMessages } from "@repo/i18n";
import { NextIntlClientProvider, useLocale, useMessages } from "next-intl";
import type { PropsWithChildren } from "react";

import { SessionProvider } from "./SessionProvider";

export function AuthProviders({
	auth,
	children,
}: PropsWithChildren<{ auth: UnifiedAppMessages["auth"] }>) {
	const messages = useMessages();
	const locale = useLocale();
	return (
		<NextIntlClientProvider locale={locale} messages={{ ...messages, auth }}>
			<SessionProvider>{children}</SessionProvider>
		</NextIntlClientProvider>
	);
}
