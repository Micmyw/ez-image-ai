"use client";

import { SessionProvider } from "@auth/components/SessionProvider";
import {
	type AbstractIntlMessages,
	NextIntlClientProvider,
	useLocale,
	useMessages,
} from "next-intl";
import dynamic from "next/dynamic";
import type { PropsWithChildren } from "react";

import { ConfirmationAlertProvider } from "./ConfirmationAlertProvider";

// Public routes also reference the registered server boundary. Keep organization
// tools out of their initial scripts, while retaining SSR for registered users.
const ActiveOrganizationProvider = dynamic(() =>
	import("@organizations/components/ActiveOrganizationProvider").then(
		(module) => module.ActiveOrganizationProvider,
	),
);

export function RegisteredWorkspaceProviders({
	children,
	imagePassMessages,
	mediaMessages,
	checkoutReturnMessages,
	creditPackCheckoutReturnMessages,
	settingsMessages,
	supportMessages,
	organizationMessages,
}: PropsWithChildren<{
	imagePassMessages: AbstractIntlMessages;
	mediaMessages: AbstractIntlMessages;
	checkoutReturnMessages: AbstractIntlMessages;
	creditPackCheckoutReturnMessages: AbstractIntlMessages;
	settingsMessages: AbstractIntlMessages;
	supportMessages: AbstractIntlMessages;
	organizationMessages: AbstractIntlMessages;
}>) {
	const messages = useMessages();
	const locale = useLocale();
	return (
		<NextIntlClientProvider
			locale={locale}
			messages={{
				...messages,
				imagePass: imagePassMessages,
				media: mediaMessages,
				checkoutReturn: checkoutReturnMessages,
				creditPackCheckoutReturn: creditPackCheckoutReturnMessages,
				settings: settingsMessages,
				support: supportMessages,
				organizations: organizationMessages,
			}}
		>
			<SessionProvider>
				<ActiveOrganizationProvider>
					<ConfirmationAlertProvider>{children}</ConfirmationAlertProvider>
				</ActiveOrganizationProvider>
			</SessionProvider>
		</NextIntlClientProvider>
	);
}
