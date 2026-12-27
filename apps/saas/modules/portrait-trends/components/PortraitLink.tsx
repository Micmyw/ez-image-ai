"use client";

import type { PORTRAIT_TOOL_PATHS } from "@repo/config/homepage-ideas";
import Link from "next/link";
import type { ReactNode } from "react";

import { portraitLinkEvents } from "../lib/analytics";

export function PortraitLink({
	entry,
	href,
	className,
	children,
}: {
	entry: "related_tool" | "video_templates";
	href: (typeof PORTRAIT_TOOL_PATHS)[keyof typeof PORTRAIT_TOOL_PATHS];
	className?: string;
	children: ReactNode;
}) {
	return (
		<Link href={href} prefetch={false} className={className} {...portraitLinkEvents(href, entry)}>
			{children}
		</Link>
	);
}
