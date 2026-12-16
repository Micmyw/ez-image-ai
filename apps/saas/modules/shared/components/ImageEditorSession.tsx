import { isCredentialFreePublicDocument } from "@auth/lib/auth-cookie";
import { getSession } from "@auth/lib/server";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import { StudioShell } from "@shared/components/studio/StudioShell";
import { headers } from "next/headers";
import type { ComponentProps, PropsWithChildren } from "react";

import { RegisteredWorkspaceBoundary } from "./RegisteredWorkspaceBoundary";

// The account snapshot must reach the header and editor together. Public
// visitors without credentials can stream the page without waiting for auth.
export async function ImageEditorSession({
	children,
	withSidebar = false,
}: PropsWithChildren<{ withSidebar?: boolean }>) {
	if (isCredentialFreePublicDocument(await headers())) return children;
	const session = await getSession();
	if (!session || isAnonymousUser(session.user)) return children;
	return (
		<RegisteredWorkspaceBoundary imageEditor withSidebar={withSidebar}>
			{children}
		</RegisteredWorkspaceBoundary>
	);
}

export function ImageStudioShell(props: ComponentProps<typeof StudioShell>) {
	return (
		<ImageEditorSession withSidebar>
			<StudioShell {...props} />
		</ImageEditorSession>
	);
}
