import { SessionProvider } from "@auth/components/SessionProvider";
import { sessionQueryKey } from "@auth/lib/api";
import { getSession } from "@auth/lib/server";
import { OnboardingForm } from "@onboarding/components/OnboardingForm";
import { config } from "@repo/auth/config";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import { AuthWrapper } from "@shared/components/AuthWrapper";
import { getServerQueryClient } from "@shared/lib/server";
import { dehydrate, HydrationBoundary } from "@tanstack/react-query";
import { getTranslations } from "next-intl/server";
import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function generateMetadata() {
	const t = await getTranslations("onboarding");

	return {
		title: t("title"),
	};
}

export default async function OnboardingPage() {
	const session = await getSession();

	if (!session) {
		redirect("/login");
	}
	if (isAnonymousUser(session.user)) redirect("/try");

	if (!config.users.enableOnboarding || session.user.onboardingComplete) {
		redirect("/");
	}

	// This page needs the member and avatar, without the workspace's orders,
	// organization list or editor account data.
	const client = getServerQueryClient();
	client.setQueryData(sessionQueryKey, session);
	return (
		<HydrationBoundary state={dehydrate(client)}>
			<SessionProvider>
				<AuthWrapper>
					<OnboardingForm />
				</AuthWrapper>
			</SessionProvider>
		</HydrationBoundary>
	);
}
