import { AppWrapper } from "@shared/components/AppWrapper";
import { MainAccountBoundary } from "@shared/components/MainAccountBoundary";
import { RegisteredWorkspaceBoundary } from "@shared/components/RegisteredWorkspaceBoundary";
import type { PropsWithChildren } from "react";

export const dynamic = "force-dynamic";
export const revalidate = 0;

// Keep the account gates for direct library links. The image workspace
// already loads the balance and navigation these pages share with Create.
export default function ImageLibraryLayout({ children }: PropsWithChildren) {
	return (
		<RegisteredWorkspaceBoundary imageEditor>
			<MainAccountBoundary>
				<AppWrapper>{children}</AppWrapper>
			</MainAccountBoundary>
		</RegisteredWorkspaceBoundary>
	);
}
