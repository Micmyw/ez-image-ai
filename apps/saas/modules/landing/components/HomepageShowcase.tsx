"use client";

import { trackBrowserGrowthEvent } from "@repo/utils/lib/growth-analytics-browser";
import { ConsentBanner } from "@shared/components/ConsentBanner";
import { useCookieConsent } from "@shared/hooks/cookie-consent";
import { ArrowUpRightIcon, ChevronsLeftRightIcon, XIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useLayoutEffect, useMemo, useRef, useState } from "react";

import {
	canAutoShowHomepageShowcase,
	HOMEPAGE_SHOWCASE_COMPACT_COMPARISON,
	HOMEPAGE_SHOWCASE_COMPACT_QUERY,
	HOMEPAGE_SHOWCASE_DELAY_MS,
	HOMEPAGE_SHOWCASE_MEDIA,
	HOMEPAGE_SHOWCASE_PRELOAD_ID,
	type HomepageShowcaseCopy,
	type HomepageShowcaseEntry,
} from "../lib/homepage-showcase";
import {
	mountHomepageShowcase,
	type ShowcaseDialogElement,
	type ShowcasePreloadScript,
} from "../lib/homepage-showcase-browser";
import { LANDING_PROMPT_SELECTED_EVENT } from "../lib/prompt-selection";
import { useLandingPromptSelection } from "../lib/use-landing-prompt-selection";
import { HomepageShowcaseDialogContent } from "./HomepageShowcaseDialog";

import "./homepage-showcase.css";

export function HomepageShowcase({
	slides: entries,
	copy,
}: {
	slides: HomepageShowcaseEntry[];
	copy: HomepageShowcaseCopy;
}) {
	const dialogRef = useRef<ShowcaseDialogElement>(null);
	const titleRef = useRef<HTMLHeadingElement>(null);
	const [enhanced, setEnhanced] = useState(false);
	const [open, setOpen] = useState(false);
	const [index, setIndex] = useState(0);
	const router = useRouter();
	const applyPrompt = useLandingPromptSelection();
	const { policyReady, showBanner } = useCookieConsent();
	const slides = useMemo(
		() => entries.map((entry) => ({ ...entry, ...HOMEPAGE_SHOWCASE_MEDIA[entry.key] })),
		[entries],
	);
	const first = slides[0];
	const slide = slides[index];

	const select = (nextIndex: number) => {
		const selected = slides[nextIndex];
		if (
			!selected ||
			nextIndex === index ||
			dialogRef.current?.hasAttribute("data-showcase-closing")
		)
			return;
		void trackBrowserGrowthEvent({
			name: "homepage_idea_preview_selected",
			properties: { homepageIdea: selected.key, homepagePlacement: "showcase", status: "selected" },
		});
		setIndex(nextIndex);
	};

	const onCreate = useRef<(event: MouseEvent) => void>(undefined);
	useLayoutEffect(() => {
		onCreate.current = (event: MouseEvent) => {
			if (!slide) return;
			void trackBrowserGrowthEvent({
				name: "homepage_idea_selected",
				properties: {
					homepageIdea: slide.key,
					homepagePlacement: "showcase",
					status: "selected",
				},
			});
			if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
				return;
			event.preventDefault();
			dialogRef.current?.homepageShowcase?.close({
				immediate: Boolean(slide.prompt),
				restoreFocus: false,
				afterClose: () => {
					if (
						!slide.prompt ||
						(!applyPrompt(slide.prompt, "if-empty") &&
							!dialogRef.current?.homepageShowcase?.pickInitialPhoto(slide.prompt))
					)
						router.push(slide.href);
				},
			});
		};
	}, [applyPrompt, router, slide]);

	useLayoutEffect(() => {
		const dialog = dialogRef.current;
		if (!dialog || !first || first.kind !== "comparison") return;
		const preload = document.getElementById(
			HOMEPAGE_SHOWCASE_PRELOAD_ID,
		) as ShowcasePreloadScript | null;
		const start = preload?.homepageShowcaseStart;
		const fromParser = start?.href === location.href ? start : undefined;
		const canAutoOpen =
			location.pathname === "/" && canAutoShowHomepageShowcase(location.search, location.hash);
		const controller = mountHomepageShowcase(dialog, {
			sources:
				fromParser?.sources ??
				(matchMedia(HOMEPAGE_SHOWCASE_COMPACT_QUERY).matches
					? HOMEPAGE_SHOWCASE_COMPACT_COMPARISON
					: first),
			earliestOpen: canAutoOpen
				? (fromParser?.time ?? performance.now()) + HOMEPAGE_SHOWCASE_DELAY_MS
				: null,
			promptEvent: LANDING_PROMPT_SELECTED_EVENT,
		});
		const disconnect = controller.connect({
			onOpenChange: setOpen,
			onCreate: (event) => onCreate.current?.(event),
		});
		setEnhanced(true);
		return disconnect;
	}, [first]);

	useLayoutEffect(() => {
		const dialog = dialogRef.current;
		if (!dialog) return;
		// Leave the opening position in place if the privacy policy resolves while this is open.
		if (!dialog.open) dialog.toggleAttribute("data-consent-space", !policyReady || showBanner);
		if (dialog.open) dialog.homepageShowcase?.prepareComparison();
	}, [index, open, policyReady, showBanner]);

	if (!slide) return null;
	return (
		<>
			<button
				type="button"
				className="homepage-showcase-trigger quick-start-card"
				aria-label={copy.trigger}
				aria-describedby="quick-start-watercolor"
				onClick={() => setIndex(0)}
				aria-haspopup="dialog"
				aria-controls="homepage-showcase"
			>
				<span className="quick-start-art quick-start-comparison" aria-hidden="true">
					{/* Keep task recovery and deep links independent from the auto-open image pair. */}
					<img
						src="/images/landing/frames/paint-480.f8320202628dfa77.webp"
						width={480}
						height={270}
						loading="lazy"
						decoding="async"
						alt=""
					/>
					<img
						src="/images/landing/frames/coast-480.1dca2b416fe5bba5.webp"
						width={480}
						height={270}
						loading="lazy"
						decoding="async"
						alt=""
					/>
					<span>
						<ChevronsLeftRightIcon size={24} />
					</span>
				</span>
				<span className="quick-start-copy" id="quick-start-watercolor">
					{first?.label}
					<ArrowUpRightIcon size={17} aria-hidden="true" />
				</span>
			</button>
			<dialog
				ref={dialogRef}
				onAuxClick={(event) => {
					if (
						event.button === 1 &&
						event.target instanceof Element &&
						event.target.closest("[data-showcase-create]") &&
						!event.currentTarget.hasAttribute("data-showcase-closing")
					)
						onCreate.current?.(event.nativeEvent);
				}}
				onKeyDown={(event) => {
					if (
						!enhanced ||
						event.metaKey ||
						event.ctrlKey ||
						event.altKey ||
						event.shiftKey ||
						event.target instanceof HTMLInputElement
					)
						return;
					if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
						event.preventDefault();
						select((index + (event.key === "ArrowLeft" ? -1 : 1) + slides.length) % slides.length);
					}
				}}
				id="homepage-showcase"
				className="homepage-showcase"
				aria-labelledby="homepage-showcase-title"
				aria-describedby="homepage-showcase-description"
				data-homepage-showcase={open ? "" : undefined}
				data-consent-space=""
				data-showcase-enhanced={enhanced ? "" : undefined}
				data-test="homepage-showcase"
				suppressHydrationWarning
			>
				<HomepageShowcaseDialogContent
					slides={slides}
					copy={copy}
					index={index}
					select={select}
					open={open}
					showPicker={enhanced && open}
					titleRef={titleRef}
				/>
				{open && <ConsentBanner returnFocus={titleRef} />}
				<button type="button" aria-label={copy.close} data-showcase-close="">
					<XIcon size={18} aria-hidden="true" />
				</button>
			</dialog>
		</>
	);
}
