"use client";

import Link from "next/link";
import type { ComponentProps } from "react";

// The sidebar, article links and footer share this policy, including on mobile.
export function DocsLink({ href = "#", ...props }: ComponentProps<"a">) {
	// Only full document requests can use the built home and editor pages.
	if (href === "/" || href === "/create")
		return (
			<a {...props} href={href}>
				{props.children}
			</a>
		);
	return <Link {...props} href={href} prefetch={false} />;
}
