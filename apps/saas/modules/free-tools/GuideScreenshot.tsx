"use client";

import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@repo/ui/components/dialog";
import { Maximize2, ZoomIn } from "lucide-react";
import { useState } from "react";

import styles from "./guide.module.css";

export function GuideScreenshot({
	src,
	alt,
	width,
	height,
	title,
}: {
	src: string;
	alt: string;
	width: number;
	height: number;
	title: string;
}) {
	const [fit, setFit] = useState(true);
	return (
		<Dialog
			onOpenChange={(open) => {
				if (open) setFit(true);
			}}
		>
			<DialogTrigger className={styles.zoom} aria-label={`Enlarge screenshot for ${title}`}>
				<img src={src} alt={alt} width={width} height={height} loading="lazy" decoding="async" />
				<ZoomIn aria-hidden size={17} />
			</DialogTrigger>
			<DialogContent
				className={styles.viewer}
				data-portrait={height > width}
				overlayProps={{ className: styles.shade }}
			>
				<DialogTitle className={styles.viewerTitle}>{title}</DialogTitle>
				<button
					className={styles.sizeToggle}
					type="button"
					aria-label={fit ? "Zoom in" : "Fit screenshot"}
					onClick={() => setFit(!fit)}
				>
					{fit ? <ZoomIn size={18} /> : <Maximize2 size={18} />}
				</button>
				<section className={styles.frame} data-fit={fit} aria-label="Enlarged screenshot">
					<img src={src} alt={alt} width={width} height={height} />
				</section>
			</DialogContent>
		</Dialog>
	);
}
