import { RegisteredWorkspaceBoundary } from "@shared/components/RegisteredWorkspaceBoundary";
import type { PropsWithChildren } from "react";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export default function AuthenticatedLayout({ children }: PropsWithChildren) {
	return <RegisteredWorkspaceBoundary>{children}</RegisteredWorkspaceBoundary>;
}
