import { getSession } from "@auth/lib/server";
import {
	RegisteredEditor,
	type CreatePageFilters,
} from "@media/components/editor/RegisteredEditor";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import { MainAccountBoundary } from "@shared/components/MainAccountBoundary";

import { LandingGenerator } from "../../landing/components/LandingGenerator";

export async function ImageToolWorkspace({
	searchParams,
	preferExplicitBrowserDraft,
	guestKey,
	withSidebar = true,
	onboardingPath,
}: {
	searchParams: Promise<CreatePageFilters>;
	preferExplicitBrowserDraft?: boolean;
	guestKey?: string;
	withSidebar?: boolean;
	onboardingPath?: "/image-to-image";
}) {
	const session = await getSession();
	if (!session || isAnonymousUser(session.user)) return <LandingGenerator key={guestKey} />;

	const editor = onboardingPath ? { path: onboardingPath, params: await searchParams } : undefined;
	return (
		<MainAccountBoundary editor={editor}>
			<RegisteredEditor
				searchParams={searchParams}
				withSidebar={withSidebar}
				preferExplicitBrowserDraft={preferExplicitBrowserDraft}
			/>
		</MainAccountBoundary>
	);
}
