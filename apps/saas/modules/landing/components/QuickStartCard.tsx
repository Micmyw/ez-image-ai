"use client";

import { ArrowUpRightIcon } from "lucide-react";
import Image from "next/image";

import type { QuickStartIdea } from "../lib/quick-start-ideas";
import { QuickStartAction } from "./QuickStartAction";

export type QuickStartCardData = {
	key: QuickStartIdea;
	href: string;
	image: string;
	prompt?: string;
	title: string;
	action: string;
	alt: string;
};

export function QuickStartCard({ card }: { card: QuickStartCardData }) {
	const artwork = {
		src: card.image,
		fill: true,
		sizes: "(max-width: 700px) 46vw, (min-width: 1280px) 288px, 23vw",
		loading: "lazy" as const,
	};
	return (
		<div className="quick-start-card-wrap">
			<QuickStartAction idea={card.key} href={card.href} prompt={card.prompt}>
				<div className={`quick-start-art quick-start-art--${card.key}`}>
					<Image {...artwork} alt={card.alt} />
					{card.key === "gta-6-wallpaper" && (
						<span aria-hidden="true">
							<Image {...artwork} alt="" />
						</span>
					)}
				</div>
				<div className="quick-start-copy">
					<h3>{card.title}</h3>
					<span className="sr-only">{card.action}</span>
					<ArrowUpRightIcon size={17} aria-hidden="true" />
				</div>
			</QuickStartAction>
		</div>
	);
}
