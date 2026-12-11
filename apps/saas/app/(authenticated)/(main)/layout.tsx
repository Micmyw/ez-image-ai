import { MainAccountBoundary } from "@shared/components/MainAccountBoundary";
import type { PropsWithChildren } from "react";

export default function MainLayout({ children }: PropsWithChildren) {
	return <MainAccountBoundary>{children}</MainAccountBoundary>;
}
