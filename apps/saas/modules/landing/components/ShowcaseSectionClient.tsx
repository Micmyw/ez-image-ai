"use client";

import { ArrowUpRightIcon, CheckIcon, MousePointerClickIcon, SparklesIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";

import { SHOWCASE_ITEMS } from "../lib/showcase-items";
import {
	useLandingPromptSelection,
	usePromptEditorReady,
} from "../lib/use-landing-prompt-selection";

import "./showcase.css";

const filters = ["all", "portraits", "objects", "places", "illustration"] as const;
type Category = (typeof filters)[number];
type ExampleKey = (typeof SHOWCASE_ITEMS)[number]["key"];
export type PromptFilters = Record<Category, string>;

const categoryByExample = {
	birthdayPortrait: "portraits",
	emerald: "portraits",
	velvetFox: "portraits",
	cobalt: "objects",
	tangerineCamera: "objects",
	citrus: "objects",
	mediterranean: "places",
	lunarGreenhouse: "places",
	blueHour: "places",
	desertPool: "places",
	origamiKoi: "illustration",
	paperTrain: "illustration",
	porcelainTide: "illustration",
} satisfies Record<ExampleKey, Exclude<Category, "all">>;

export function ShowcaseSectionClient({
	standalone,
	artworks,
	filters: labels,
}: {
	standalone: boolean;
	artworks: Readonly<Record<string, ReactNode>>;
	filters?: PromptFilters;
}) {
	const t = useTranslations("home.showcase");
	const editorReady = usePromptEditorReady();
	const Heading = standalone ? "h1" : "h2";
	const apply = useLandingPromptSelection();
	const [selectedKey, setSelectedKey] = useState<ExampleKey>();
	const [category, setCategory] = useState<Category>("all");
	function choosePrompt(key: ExampleKey) {
		if (apply(t(`items.${key}.prompt`))) setSelectedKey(key);
	}

	return (
		<section
			id="examples"
			data-editor-dock-clear=""
			aria-labelledby="examples-title"
			className="showcase-section scroll-mt-20 py-14 text-white sm:py-20 relative overflow-hidden bg-transparent"
		>
			<div className="relative container">
				<div className="showcase-heading gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(18rem,0.55fr)] lg:text-left grid items-end text-center">
					<div>
						<p className="gap-2 text-xs font-bold text-violet-300 inline-flex items-center tracking-[0.16em] uppercase">
							<SparklesIcon className="size-3.5" aria-hidden="true" />
							{t("eyebrow")}
						</p>
						<Heading
							id="examples-title"
							className="mt-3 max-w-4xl text-3xl font-semibold sm:text-4xl lg:text-5xl leading-[1.02] tracking-[-0.045em] text-balance"
						>
							{t("title")}
						</Heading>
					</div>
					<div className="lg:justify-self-end">
						<p className="max-w-xl text-base leading-7 text-slate-300 sm:text-lg">
							{t("description")}
						</p>
						<p className="mt-4 gap-2 text-sm font-semibold text-orange-200 inline-flex items-center">
							<MousePointerClickIcon className="size-4" aria-hidden="true" />
							{t("instruction")}
						</p>
					</div>
				</div>

				{labels && (
					<fieldset className="showcase-filters" aria-labelledby="examples-title">
						{filters.map((filter) => (
							<button
								type="button"
								key={filter}
								id={filter === "all" ? "show-all-examples" : undefined}
								aria-pressed={category === filter}
								aria-controls="prompt-gallery"
								onClick={() => setCategory(filter)}
							>
								{labels[filter]}
							</button>
						))}
					</fieldset>
				)}
				<div className="showcase-grid" id="prompt-gallery">
					{SHOWCASE_ITEMS.map((item) => (
						<article
							key={item.key}
							data-example={item.key}
							hidden={
								Boolean(labels) && category !== "all" && categoryByExample[item.key] !== category
							}
							className="showcase-card"
							data-orientation={item.width > item.height ? "landscape" : "portrait"}
							data-selected={selectedKey === item.key || undefined}
						>
							<ShowcasePromptAction
								standalone={standalone}
								ready={editorReady}
								exampleKey={item.key}
								selected={selectedKey === item.key}
								onSelect={() => choosePrompt(item.key)}
							>
								<div className="showcase-artwork">
									{artworks[item.key]}
									<span className="showcase-tag">{t(`items.${item.key}.tag`)}</span>
								</div>
								<div className="showcase-caption">
									<h3 className="sr-only">{t(`items.${item.key}.title`)}</h3>
									<p>{t(`items.${item.key}.prompt`)}</p>
									<span className="showcase-action">
										{selectedKey === item.key ? t("promptAdded") : t("usePrompt")}
										{selectedKey === item.key ? (
											<CheckIcon size={16} aria-hidden="true" />
										) : (
											<ArrowUpRightIcon size={16} aria-hidden="true" />
										)}
									</span>
								</div>
							</ShowcasePromptAction>
						</article>
					))}
				</div>
				{(category === "all" || category === categoryByExample.birthdayPortrait) && (
					<p className="mt-6 max-w-3xl text-xs leading-5 text-slate-400">{t("provenanceNote")}</p>
				)}
			</div>
		</section>
	);
}

function ShowcasePromptAction({
	standalone,
	ready,
	exampleKey,
	selected,
	onSelect,
	children,
}: {
	standalone: boolean;
	ready: boolean;
	exampleKey: string;
	selected: boolean;
	onSelect: () => void;
	children: ReactNode;
}) {
	const className =
		"showcase-trigger @container relative block w-full overflow-hidden text-left focus-visible:outline-none";
	// A document navigation can use the built editor for the selected example.
	return standalone ? (
		<a className={className} href={`/create?example=${exampleKey}`}>
			{children}
		</a>
	) : (
		<button
			type="button"
			disabled={!ready}
			className={className}
			aria-pressed={selected}
			onClick={onSelect}
		>
			{children}
		</button>
	);
}
