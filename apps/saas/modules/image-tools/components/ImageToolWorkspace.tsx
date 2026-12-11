import { getSession } from "@auth/lib/server";
import {
	RegisteredEditor,
	type CreatePageFilters,
} from "@media/components/editor/RegisteredEditor";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import { MainAccountBoundary } from "@shared/components/MainAccountBoundary";
import { RegisteredWorkspaceBoundary } from "@shared/components/RegisteredWorkspaceBoundary";

import { LandingGenerator } from "../../landing/components/LandingGenerator";

export async function ImageToolWorkspace({
	searchParams,
	preferExplicitBrowserDraft,
}: {
	searchParams: Promise<CreatePageFilters>;
	preferExplicitBrowserDraft?: boolean;
}) {
	const session = await getSession();
	return session && !isAnonymousUser(session.user) ? (
		<RegisteredWorkspaceBoundary>
			<MainAccountBoundary>
				<RegisteredEditor
					searchParams={searchParams}
					preferExplicitBrowserDraft={preferExplicitBrowserDraft}
				/>
			</MainAccountBoundary>
		</RegisteredWorkspaceBoundary>
	) : (
		<LandingGenerator />
	);
}
