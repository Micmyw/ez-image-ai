"use client";

import { ImageModelIcon } from "@media/components/ImageModelIcon";
import { imageModelHref } from "@media/hooks/use-model-navigation";
import { imageCatalog } from "@media/lib/image-catalog";
import { imageDestinations } from "@shared/components/studio/public-navigation";
import {
	ArrowRight,
	ArrowUpRight,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	ChevronUp,
	LayoutGrid,
	Pause,
	Play,
} from "lucide-react";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { freeImageTools, toolCover } from "../../free-tools/catalog";
import { ToolMark } from "../../free-tools/ToolMark";
import { portraitLinkEvents } from "../../portrait-trends/lib/analytics";
import type { SHOWCASE_ITEMS } from "../lib/showcase-items";
import {
	useLandingPromptSelection,
	usePromptEditorReady,
} from "../lib/use-landing-prompt-selection";

import accent from "../../free-tools/tool-accent.module.css";
import styles from "./image-discovery.module.css";

const labels = {
	animal: "Animal Twin AI",
	figurine: "Photo to Figurine",
	portraits: "Portrait Packs",
	vector: "AI SVG Generator",
	animation: "AI GIF Generator",
	christmas: "Christmas Wallpaper",
	sunset: "GTA 6 Wallpaper",
	loading: "GTA Loading Screen",
	coloring: "Photo to Coloring Page",
	generate: "AI Image Generator",
	remix: "Image to Image",
};

const sampleLabels = {
	compress: "418 KB → 160 KB",
	blur: "Face blur · 65%",
	heic: "HEIC → JPG",
};

const tools = [
	...freeImageTools.map(({ id, englishLabel, href }) => ({
		id,
		label: englishLabel,
		href,
		free: true as const,
	})),
	{
		id: "reference" as const,
		label: "Reference Image Editor",
		href: "/reference-image-editor",
		free: false as const,
	},
	...imageDestinations.map(({ preview, href }) => ({
		id: preview,
		label: labels[preview],
		href,
		free: false as const,
	})),
];

const picks = [
	["image-gpt-image-2", "Everyday photo edits and new images"],
	["image-nano-banana-3", "Combine photos and isolate subjects"],
	["image-seedream-5-5", "Realistic textures and precise edits"],
	["image-minimax-h3", "Build a scene from references"],
	["image-gpt-image-2-6-flare", "Illustrations, graphics and SVGs"],
	["image-gpt-image-2-6-sunburst", "Detailed artwork and looping GIFs"],
	["image-nano-banana-2-lite", "Quick edits with one reference"],
	["image-nano-banana-pro", "Product photos and visual layouts"],
	["image-seedream-5-lite", "Explore variations in lighting and style"],
] as const;

function ToolShelf() {
	const [expanded, setExpanded] = useState(false);
	const [playGif, setPlayGif] = useState(false);
	const rail = useRef<HTMLUListElement>(null);
	const [edges, setEdges] = useState({ start: true, end: false });
	useEffect(() => {
		const list = rail.current;
		if (!list || expanded) return;
		function update() {
			if (!list) return;
			const start = list.scrollLeft < 2;
			const end = list.scrollLeft + list.clientWidth >= list.scrollWidth - 2;
			setEdges((old) => (old.start === start && old.end === end ? old : { start, end }));
		}
		const observer = new ResizeObserver(update);
		observer.observe(list);
		list.addEventListener("scroll", update, { passive: true });
		update();
		return () => {
			observer.disconnect();
			list.removeEventListener("scroll", update);
		};
	}, [expanded]);

	function move(direction: number) {
		const list = rail.current;
		if (list) list.scrollBy({ left: direction * list.clientWidth * 0.8 });
	}

	return (
		<section id="image-tools" aria-labelledby="tool-shelf-title">
			<div className={styles.heading}>
				<h2 id="tool-shelf-title">Image tools</h2>
				<button
					type="button"
					aria-expanded={expanded}
					aria-controls="image-tool-list"
					onClick={() => {
						setPlayGif(false);
						setExpanded(!expanded);
					}}
				>
					{expanded ? (
						<>
							Show less <ChevronUp size={16} />
						</>
					) : (
						<>
							All tools <LayoutGrid size={15} />
						</>
					)}
				</button>
			</div>
			<div className={styles.rail} data-expanded={expanded} data-end={edges.end}>
				{!expanded && (
					<button
						className={styles.prev}
						type="button"
						disabled={edges.start}
						aria-label="Previous image tools"
						onClick={() => move(-1)}
					>
						<ChevronLeft size={19} />
					</button>
				)}
				<ul ref={rail} id="image-tool-list" className={styles.tiles}>
					{tools.map(({ id, label, href, free }) => (
						<li key={href}>
							<Link
								href={href}
								prefetch={false}
								className={free ? accent[id] : undefined}
								{...portraitLinkEvents(href, "image_tools")}
							>
								<span className={styles.cover}>
									<img
										alt=""
										loading="lazy"
										width={440}
										height={330}
										src={
											id === "reference"
												? "/images/image-to-image/style-before-320.7ef513af5300.webp"
												: id === "animation" && playGif
													? "/images/models/gpt-image-2-6/origami-hummingbird.gif"
													: toolCover(id)
										}
										onError={id === "animation" ? () => setPlayGif(false) : undefined}
									/>
									{id === "reference" && (
										<img
											className={styles.reference}
											src="/images/models/variants/nano-mouse-tea-640.f98e2fa7a38db6a7.webp"
											alt=""
											width={88}
											height={88}
											loading="lazy"
										/>
									)}
									{free && (
										<>
											<span className={styles.free}>
												<ToolMark tool={id} />
												Free
											</span>
											<span className={styles.sampleLabel} aria-hidden>
												{sampleLabels[id]}
											</span>
										</>
									)}
								</span>
								<span className={styles.tileTitle}>
									{label}
									<ArrowRight size={15} aria-hidden />
								</span>
							</Link>
							{id === "animation" && (
								<button
									type="button"
									className={styles.play}
									aria-label={playGif ? "Pause GIF preview" : "Play GIF preview"}
									onClick={() => setPlayGif(!playGif)}
								>
									{playGif ? <Pause size={16} /> : <Play size={16} />}
								</button>
							)}
						</li>
					))}
				</ul>
				{!expanded && (
					<button
						className={styles.next}
						type="button"
						disabled={edges.end}
						aria-label="Next image tools"
						onClick={() => move(1)}
					>
						<ChevronRight size={19} />
					</button>
				)}
			</div>
		</section>
	);
}

type EditingIdeasProps = {
	ideas: ReadonlyArray<{
		key: (typeof SHOWCASE_ITEMS)[number]["key"];
		label: string;
		artwork: ReactNode;
	}>;
	total: number;
};

function EditingIdeas({ ideas, total }: EditingIdeasProps) {
	const t = useTranslations("home.showcase");
	const ready = usePromptEditorReady();
	const apply = useLandingPromptSelection();
	return (
		<section id="editing-ideas" aria-labelledby="editing-ideas-title">
			<div className={styles.heading}>
				<h2 id="editing-ideas-title">Image editing ideas</h2>
				<a
					href="#examples"
					onClick={(event) => {
						if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
						document.getElementById("show-all-examples")?.click();
					}}
				>
					View all {total} <ArrowRight size={16} aria-hidden />
				</a>
			</div>
			<ul className={styles.ideas}>
				{ideas.map(({ key, label, artwork }) => (
					<li key={key}>
						<button
							type="button"
							data-editing-idea={key}
							aria-label={`Use prompt for ${label}`}
							disabled={!ready}
							onClick={() => apply(t(`items.${key}.prompt`))}
						>
							<span className={styles.ideaArt}>{artwork}</span>
							<span className={styles.ideaCaption}>
								<strong>{label}</strong>
								<span>
									Use prompt <ArrowUpRight size={15} aria-hidden />
								</span>
							</span>
						</button>
					</li>
				))}
			</ul>
		</section>
	);
}

export function ImageDiscovery(props: EditingIdeasProps) {
	const [expanded, setExpanded] = useState(false);
	return (
		<div className={styles.discovery} data-image-discovery="" data-editor-dock-clear="">
			<ToolShelf />
			<section id="models" aria-labelledby="explore-models-title">
				<div className={styles.heading}>
					<h2 id="explore-models-title">Featured image models</h2>
					<Link href="/models" prefetch={false}>
						All models <ArrowRight size={16} />
					</Link>
				</div>
				<ul className={styles.models} id="featured-image-models" data-expanded={expanded}>
					{picks.map(([key, description]) => {
						const product = imageCatalog.products.find(
							(item) => item.key === key && item.skuMatrix?.cells.length,
						);
						return product ? (
							<li key={key} data-family={key.split("-")[1]}>
								<Link href={imageModelHref(key)} prefetch={false}>
									<span className={styles.logo}>
										<ImageModelIcon productKey={key} size={24} />
									</span>
									<span>
										<strong>{product.label}</strong>
										<small>{description}</small>
									</span>
									<ChevronRight className={styles.cue} size={15} />
								</Link>
							</li>
						) : null;
					})}
				</ul>
				<button
					className={styles.more}
					type="button"
					aria-expanded={expanded}
					aria-controls="featured-image-models"
					onClick={() => setExpanded(!expanded)}
				>
					{expanded ? (
						<>
							Show fewer models <ChevronUp size={16} />
						</>
					) : (
						<>
							Show more models <ChevronDown size={16} />
						</>
					)}
				</button>
			</section>
			<EditingIdeas {...props} />
		</div>
	);
}
