import { getSession } from "@auth/lib/server";
import {
	RegisteredEditor,
	type CreatePageFilters,
} from "@media/components/editor/RegisteredEditor";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import { MainAccountBoundary } from "@shared/components/MainAccountBoundary";

import { LandingGenerator } from "../../landing/components/LandingGenerator";
import { referencePrompts } from "../../landing/lib/reference-prompt";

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
	onboardingPath?: "/image-to-image" | "/reference-image-editor";
}) {
	const session = await getSession();
	if (!session || isAnonymousUser(session.user)) return <LandingGenerator key={guestKey} />;

	const editor = onboardingPath ? { path: onboardingPath, params: await searchParams } : undefined;
	return (
		<MainAccountBoundary editor={editor}>
			<RegisteredEditor
				searchParams={searchParams}
				withSidebar={withSidebar}
				sourceOnlyPrompt={
					onboardingPath === "/reference-image-editor" ? referencePrompts.style : undefined
				}
				referencePair={onboardingPath === "/reference-image-editor"}
				requireReference={onboardingPath === "/reference-image-editor"}
				preferExplicitBrowserDraft={preferExplicitBrowserDraft}
			/>
		</MainAccountBoundary>
	);
}
