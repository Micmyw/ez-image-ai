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
	return (
		<div className="quick-start-card-wrap">
			<QuickStartAction idea={card.key} href={card.href} prompt={card.prompt}>
				<div className={`quick-start-art quick-start-art--${card.key}`}>
					<Image src={card.image} width={640} height={360} unoptimized alt={card.alt} />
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
