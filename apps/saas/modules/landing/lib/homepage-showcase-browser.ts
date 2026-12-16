type ComparisonSources = { before: string; poster: string };

export type HomepageShowcaseStart = {
	href: string;
	time: number;
	sources: ComparisonSources;
};

export type ShowcasePreloadScript = HTMLScriptElement & {
	homepageShowcaseStart?: HomepageShowcaseStart;
};

type CloseOptions = { immediate?: boolean; restoreFocus?: boolean; afterClose?: () => void };
type PreviewHandlers = {
	onOpenChange: (open: boolean) => void;
	onCreate: (event: MouseEvent) => void;
};
type HomepageShowcaseController = {
	close: (options?: CloseOptions) => void;
	pickInitialPhoto: (prompt: string) => boolean;
	prepareComparison: () => HTMLImageElement | undefined;
	connect: (handlers: PreviewHandlers) => () => void;
};

export type ShowcaseDialogElement = HTMLDialogElement & {
	homepageShowcase?: HomepageShowcaseController;
};

/** Also runs in the initial HTML. Keep this function independent of module state. */
export function mountHomepageShowcase(
	dialog: ShowcaseDialogElement,
	options: {
		sources: ComparisonSources;
		earliestOpen: number | null;
		promptEvent: string;
	},
): HomepageShowcaseController {
	if (dialog.homepageShowcase) return dialog.homepageShowcase;
	const trigger = dialog.previousElementSibling as HTMLButtonElement;
	const entryHref = location.href;
	const signal = new AbortController();
	const events = { signal: signal.signal };
	let timer: number | undefined;
	let closeTimer: number | undefined;
	let consentTimer: number | undefined;
	const editorSelector = '[data-generator-panel="image"]';
	const automatic = options.earliestOpen !== null ? new AbortController() : undefined;
	let originalReady = false;
	let previousFocus: HTMLElement | null = null;
	let outsidePointerDown = false;
	let onOpenChange: PreviewHandlers["onOpenChange"] | undefined;
	let onCreate: PreviewHandlers["onCreate"] | undefined;

	const title = () => dialog.querySelector<HTMLElement>("[data-showcase-title]");
	const getConsent = () => document.querySelector<HTMLElement>("[data-consent-banner]");
	const watchConsent = new MutationObserver(() => {
		if (!getConsent() || onOpenChange || consentTimer !== undefined) return;
		// If partial hydration stalls, unblock the page notice. Otherwise the enhanced
		// carousel will render the controls inside the same dialog without moving focus.
		consentTimer = window.setTimeout(() => {
			consentTimer = undefined;
			if (getConsent() && !onOpenChange) close({ immediate: true });
		}, 800);
	});

	function prepareComparison() {
		const images = Array.from(dialog.querySelectorAll<HTMLImageElement>("[data-showcase-source]"));
		for (const image of images) {
			if (image.hasAttribute("src")) continue;
			image.src =
				image.dataset.showcaseSource === "before" ? options.sources.before : options.sources.poster;
			if (image.dataset.showcaseSource === "poster") {
				void image.decode().then(
					() => {
						image
							.closest(".homepage-showcase-comparison")
							?.setAttribute("data-showcase-after-ready", "");
					},
					() => {
						// Keep the original displayed if the edited image is unavailable.
					},
				);
			}
		}
		return images.find((image) => image.dataset.showcaseSource === "before");
	}

	function canOpen() {
		return (
			dialog.isConnected &&
			typeof dialog.showModal === "function" &&
			!dialog.open &&
			!Array.from(
				document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"]'),
			).some((other) => other.getClientRects().length > 0) &&
			(!!onOpenChange || !getConsent())
		);
	}

	function cancelAutomatic() {
		window.clearTimeout(timer);
		automatic?.abort();
	}

	function open(auto = false) {
		if (!canOpen()) return;
		prepareComparison();
		const active = document.activeElement;
		previousFocus =
			active instanceof HTMLElement &&
			active !== document.body &&
			active !== document.documentElement
				? active
				: trigger;
		dialog.toggleAttribute("data-showcase-auto-open", auto);
		dialog.showModal();
		cancelAutomatic();
		title()?.focus({ preventScroll: true });
		if (onOpenChange) onOpenChange(true);
		else watchConsent.observe(document.body, { childList: true, subtree: true });
	}

	function close({ immediate = false, restoreFocus = true, afterClose }: CloseOptions = {}) {
		if (!dialog.open || (closeTimer !== undefined && !immediate)) return;
		window.clearTimeout(closeTimer);
		dialog.querySelector("video")?.pause();
		const finish = () => {
			closeTimer = undefined;
			watchConsent.disconnect();
			window.clearTimeout(consentTimer);
			consentTimer = undefined;
			dialog.close();
			delete dialog.dataset.showcaseAutoOpen;
			delete dialog.dataset.showcaseClosing;
			if (restoreFocus) {
				const target = previousFocus?.isConnected ? previousFocus : trigger;
				target?.focus({ preventScroll: true });
			}
			onOpenChange?.(false);
			afterClose?.();
		};
		if (immediate || matchMedia("(prefers-reduced-motion: reduce)").matches) {
			finish();
		} else {
			dialog.dataset.showcaseClosing = "";
			closeTimer = window.setTimeout(finish, 220);
		}
	}

	function pickInitialPhoto(prompt: string) {
		const input = document.getElementById("landing-source-image");
		if (!(input instanceof HTMLInputElement) || input.disabled || input.closest("[hidden]"))
			return false;
		// Keep this click and the native FileList on the same editor until React takes over.
		input.dataset.showcasePrompt = prompt;
		const panel = input.closest(editorSelector);
		const textarea = panel?.querySelector<HTMLTextAreaElement>("textarea");
		if (textarea) textarea.value = prompt;
		if (!input.files?.length && !input.closest('[data-source-selected="true"]')) input.click();
		panel?.scrollIntoView({ block: "start" });
		return true;
	}

	function hasActiveInteraction() {
		const focused = document.activeElement;
		if (focused?.isConnected && focused !== document.body && focused !== document.documentElement)
			return true;

		// Honor pointer activation and the trigger's expanded state before a lazy popup mounts.
		const pressedControl =
			':active:is(a[href], button, input, select, textarea, label, summary, [tabindex], [contenteditable], [role^="menuitem"], [aria-haspopup])';
		const expandedPopupTrigger =
			'[aria-expanded="true"]:is([aria-haspopup]:not([aria-haspopup="false"]), [role="combobox"])';
		if (document.querySelector(`${pressedControl}, ${expandedPopupTrigger}`)) return true;
		if (CSS.supports("selector(:popover-open)") && document.querySelector(":popover-open"))
			return true;
		return Array.from(document.querySelectorAll('[role="menu"], [role="listbox"]')).some(
			(popup) => !popup.closest("[hidden]") && popup.getClientRects().length > 0,
		);
	}

	function reveal() {
		window.clearTimeout(timer);
		if (
			!automatic ||
			automatic.signal.aborted ||
			!dialog.isConnected ||
			!originalReady ||
			location.href !== entryHref ||
			document.visibilityState !== "visible"
		)
			return;
		const wait = (options.earliestOpen ?? 0) - performance.now();
		if (wait > 0) {
			timer = window.setTimeout(reveal, wait);
			return;
		}
		// Input may precede this script or come from a restored draft. Focus alone
		// disappears when the picker closes or Generate replaces the composer.
		const editor = document.querySelector(editorSelector);
		if (
			editor?.querySelector<HTMLTextAreaElement>("textarea")?.value ||
			editor?.querySelector<HTMLInputElement>('input[type="file"]')?.files?.length ||
			editor?.querySelector(
				'[data-source-selected="true"], [data-guidance="busy"], [data-guest-results], [data-result-preview]',
			)
		) {
			cancelAutomatic();
			return;
		}
		// A reload can restore the scroll position of the previous showcase trigger.
		// Only a fresh visit to the demo should cancel the automatic preview.
		const demo = document.getElementById("motion-photo")?.getBoundingClientRect();
		const navigation = performance.getEntriesByType("navigation")[0] as
			| PerformanceNavigationTiming
			| undefined;
		if (
			navigation?.type !== "reload" &&
			window.scrollY > 0 &&
			demo &&
			demo.top < innerHeight * 0.8 &&
			demo.bottom > 0
		) {
			cancelAutomatic();
			return;
		}
		if (hasActiveInteraction() || !canOpen()) {
			timer = window.setTimeout(reveal, 500);
			return;
		}
		open(true);
	}

	function outside(event: MouseEvent) {
		const { left, right, top, bottom } = dialog.getBoundingClientRect();
		return (
			event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom
		);
	}

	function useSlider(event: Event) {
		const target = event.target;
		if (!(target instanceof Element)) return;
		const stop = target.closest<HTMLElement>("[data-showcase-stop]");
		const input = stop?.closest(".homepage-showcase-comparison")?.querySelector("input") ?? target;
		if (!(input instanceof HTMLInputElement) || input.type !== "range") return;
		if (stop) {
			if (event.type !== "click") return;
			input.value = stop.dataset.showcaseStop!;
		}
		const scene = input.closest<HTMLElement>(".homepage-showcase-comparison");
		if (!scene) return;
		scene.dataset.reveal = "manual";
		scene.style.setProperty("--showcase-position", `${input.value}%`);
		input.setAttribute("aria-valuetext", `${input.dataset.showcaseAfter} ${input.value}%`);
		for (const control of scene.querySelectorAll<HTMLElement>("[data-showcase-stop]")) {
			const value = Number(control.dataset.showcaseStop);
			control.setAttribute(
				"aria-pressed",
				String(
					value === 50
						? input.valueAsNumber > 0 && input.valueAsNumber < 100
						: input.valueAsNumber === value,
				),
			);
		}
	}

	dialog.addEventListener(
		"cancel",
		(event) => {
			event.preventDefault();
			close();
		},
		events,
	);
	// During partial hydration React can stop a click at document before it
	// reaches the server-rendered dialog. Capture only this preview's controls.
	const capture = { ...events, capture: true };
	window.addEventListener(
		"pointerdown",
		(event) => {
			if (!dialog.open || !(event.target instanceof Node) || !dialog.contains(event.target)) return;
			outsidePointerDown = event.target === dialog && outside(event);
			useSlider(event);
		},
		capture,
	);
	dialog.addEventListener("keydown", useSlider, events);
	dialog.addEventListener("input", useSlider, events);
	window.addEventListener(
		"click",
		(event) => {
			if (!(event.target instanceof Element)) return;
			if (trigger.contains(event.target)) {
				open();
				return;
			}
			if (!dialog.open || !dialog.contains(event.target)) return;
			if (
				event.target.closest("[data-showcase-close]") ||
				(event.target === dialog && outsidePointerDown && outside(event))
			) {
				close();
				return;
			}
			if (event.target.closest("[data-showcase-stop]")) {
				useSlider(event);
				return;
			}
			const link = event.target.closest<HTMLAnchorElement>("[data-showcase-create]");
			if (!link) return;
			if (closeTimer !== undefined) {
				event.preventDefault();
				return;
			}
			if (onCreate) {
				onCreate(event);
				return;
			}
			if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
			const prompt = link.dataset.showcasePrompt;
			if (!prompt) return;
			close({ immediate: true, restoreFocus: false });
			// Give a mounted editor first choice so it can preserve its current photo and settings.
			if (
				!window.dispatchEvent(
					new CustomEvent(options.promptEvent, {
						cancelable: true,
						detail: { prompt, photo: "if-empty" },
					}),
				) ||
				pickInitialPhoto(prompt)
			) {
				event.preventDefault();
				const editor = document.getElementById("image-editor");
				editor
					?.querySelector<HTMLElement>('[data-generator-panel="image"] textarea')
					?.focus({ preventScroll: true });
				editor?.scrollIntoView({ block: "start" });
			}
		},
		capture,
	);
	function cancelStaleEntry() {
		if (location.href !== entryHref) {
			cancelAutomatic();
			close({ immediate: true, restoreFocus: false });
		}
	}
	window.addEventListener("hashchange", cancelStaleEntry, events);
	window.addEventListener("popstate", cancelStaleEntry, events);

	if (automatic && typeof dialog.showModal === "function") {
		const whilePending = { capture: true, signal: automatic.signal };
		const edited = (event: Event) => {
			if (event.target instanceof Element && event.target.closest(editorSelector))
				cancelAutomatic();
		};
		for (const type of ["click", "input", "change", "drop", "submit"])
			window.addEventListener(type, edited, whilePending);
		document.addEventListener("visibilitychange", reveal, whilePending);
		const original = prepareComparison();
		void original?.decode().then(
			() => {
				if (automatic.signal.aborted) return;
				originalReady = true;
				reveal();
			},
			() => {
				// The regular trigger still works if the automatic preview's images are unavailable.
				cancelAutomatic();
			},
		);
	}

	const controller = {
		close,
		pickInitialPhoto,
		prepareComparison,
		connect(handlers: PreviewHandlers) {
			watchConsent.disconnect();
			window.clearTimeout(consentTimer);
			consentTimer = undefined;
			onOpenChange = handlers.onOpenChange;
			onCreate = handlers.onCreate;
			onOpenChange(dialog.open);
			return () => {
				onOpenChange = undefined;
				onCreate = undefined;
				// Strict Mode can reconnect the existing dialog. Only tear down a removed page.
				queueMicrotask(() => {
					if (dialog.isConnected) return;
					cancelAutomatic();
					window.clearTimeout(closeTimer);
					window.clearTimeout(consentTimer);
					watchConsent.disconnect();
					signal.abort();
				});
			};
		},
	};
	dialog.homepageShowcase = controller;
	return controller;
}
