import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const sliderState = vi.hoisted(() => ({
	position: 50,
	setPosition: vi.fn(),
	view: "side-by-side" as "side-by-side" | "slider",
	setView: vi.fn(),
	enlarged: null as "before" | "after" | null,
	setEnlarged: vi.fn(),
	failedBeforeUrl: undefined as string | undefined,
	setFailedBeforeUrl: vi.fn(),
}));

vi.mock("react", async (importOriginal) => {
	const actual = await importOriginal<typeof import("react")>();
	return {
		...actual,
		useState: (initial: unknown) =>
			initial === 50
				? [sliderState.position, sliderState.setPosition]
				: initial === "side-by-side"
					? [sliderState.view, sliderState.setView]
					: initial === null
						? [sliderState.enlarged, sliderState.setEnlarged]
						: [sliderState.failedBeforeUrl, sliderState.setFailedBeforeUrl],
	};
});

vi.mock("@repo/ui/components/dialog", () => ({
	Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
		open ? children : null,
	DialogContent: ({ children }: { children: React.ReactNode }) => <dialog open>{children}</dialog>,
	DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));

import { BeforeAfterSlider } from "./BeforeAfterSlider";

describe("BeforeAfterSlider", () => {
	beforeEach(() => {
		sliderState.position = 50;
		sliderState.view = "side-by-side";
		sliderState.enlarged = null;
		sliderState.setEnlarged.mockImplementation((value) => {
			sliderState.enlarged = value;
		});
		sliderState.setView.mockImplementation((view) => {
			sliderState.view = view;
		});
		sliderState.failedBeforeUrl = undefined;
		sliderState.setPosition.mockReset();
		sliderState.setFailedBeforeUrl.mockReset();
		sliderState.setFailedBeforeUrl.mockImplementation((url: string | undefined) => {
			sliderState.failedBeforeUrl = url;
		});
		sliderState.setPosition.mockImplementation((next: number | ((current: number) => number)) => {
			sliderState.position = typeof next === "function" ? next(sliderState.position) : next;
		});
	});

	it("opens the selected image and removes an unavailable original from the enlarged view", () => {
		const original = findElements(BeforeAfterSlider(sliderProps), "button").find(
			(button) => (button.props as { "aria-label"?: string })["aria-label"] === "Enlarge original",
		) as React.ReactElement<{ onClick(): void }>;
		original.props.onClick();
		expect(renderSlider()).toContain("<dialog");
		expect(sliderState.enlarged).toBe("before");
		sliderState.failedBeforeUrl = sliderProps.beforeUrl;
		expect(renderSlider()).not.toContain("<dialog");
	});

	it("provides a keyboard slider and explicit original/result alternatives", () => {
		buttonNamed(findElements(BeforeAfterSlider(sliderProps), "button"), "Slider").props.onClick();
		const markup = renderSlider();

		expect(markup).toContain('type="range"');
		expect(markup).toContain('aria-label="Compare original and edited image"');
		expect(markup).toContain("Show original");
		expect(markup).toContain("Show result");
		expect(markup).toContain('alt="Original source image"');
		expect(markup).toContain('alt="Edited result image"');
		expect(markup).not.toMatch(/aria-hidden="true"[^>]*>\s*<img[^>]+alt="Edited result image"/);
	});

	it("defaults to complete independent images and can return from the slider", () => {
		expect(renderSlider()).toContain('data-comparison-view="side-by-side"');
		expect(renderSlider()).not.toContain("clip-path");
		expect(renderSlider()).not.toContain('type="range"');
		buttonNamed(findElements(BeforeAfterSlider(sliderProps), "button"), "Slider").props.onClick();
		expect(renderSlider()).toContain('data-comparison-view="slider"');
		buttonNamed(
			findElements(BeforeAfterSlider(sliderProps), "button"),
			"Side by side",
		).props.onClick();
		expect(renderSlider()).toContain('data-comparison-view="side-by-side"');
		expect(renderSlider()).not.toContain("clip-path");
	});

	it("puts the approved image first on mobile and prioritizes it over the comparison", () => {
		const tree = BeforeAfterSlider(sliderProps);
		expect(findElements(tree, "img").map((image) => image.props)).toMatchObject([
			{ src: sliderProps.afterUrl, fetchPriority: "high" },
			{ src: sliderProps.beforeUrl, fetchPriority: "low" },
		]);
		expect(
			findElements(tree, "button")
				.slice(0, 2)
				.map((button) => button.props),
		).toMatchObject([
			{ className: expect.stringContaining("sm:order-2") },
			{ className: expect.stringContaining("sm:order-1") },
		]);
	});

	it("displays the output while the optional original is unavailable", () => {
		const markup = renderToStaticMarkup(
			<BeforeAfterSlider {...sliderProps} beforeUrl={undefined} outputOnlyAlt="Generated image" />,
		);

		expect(markup).toContain('alt="Generated image"');
		expect(markup).toContain('src="https://signed.test/output"');
		expect(markup).toContain('data-clarity-mask="true"');
		expect(markup).toContain("max-h-[min(75svh,42rem,var(--result-height))]");
		expect(markup).not.toContain('type="range"');
		expect(markup).not.toContain('src="https://signed.test/input"');
		expect(markup).not.toContain("Show original");
		expect(markup).not.toContain("Show result");
		expect(markup).not.toContain("absolute");
	});

	it("shows the input on the left and the approved output on the right at the midpoint", () => {
		sliderState.view = "slider";
		const markup = renderSlider();
		const overlay = clippedLayer(markup);
		const overlayStart = markup.indexOf('style="clip-path:inset(0 50% 0 0)"');

		expect(overlayStart).toBeGreaterThan(-1);
		expect(markup.indexOf('alt="Edited result image"')).toBeLessThan(overlayStart);
		expect(overlay).toContain('alt="Original source image"');
		expect(markup).toContain('aria-label="Enlarge original"');
		expect(markup).toContain('aria-label="Enlarge result"');
		expect(overlay).not.toContain('alt="Edited result image"');
		expect(overlay).not.toContain(">Result</span>");
	});

	it("gives the original an opaque canvas so mismatched image ratios cannot bleed through", () => {
		sliderState.view = "slider";
		const overlay = clippedLayer(renderSlider());
		expect(overlay).toContain("bg-muted");
		expect(overlay).toContain("object-contain");
	});

	it("falls back to the output when the original image fails and accepts a fresh original URL", () => {
		const tree = BeforeAfterSlider(sliderProps);
		const original = findElements(tree, "img").find(
			(image) => (image.props as { src?: string }).src === sliderProps.beforeUrl,
		) as React.ReactElement<{ onError(): void }>;
		original.props.onError();

		const fallback = renderSlider();
		expect(fallback).toContain(`src="${sliderProps.afterUrl}"`);
		expect(fallback).not.toContain('type="range"');
		expect(fallback).not.toContain(`src="${sliderProps.beforeUrl}"`);
		expect(fallback).not.toContain("Show original");

		const renewed = renderToStaticMarkup(
			<BeforeAfterSlider {...sliderProps} beforeUrl="https://signed.test/renewed-input" />,
		);
		expect(renewed).toContain('data-comparison-view="side-by-side"');
		expect(renewed).toContain('src="https://signed.test/renewed-input"');
	});

	it("shows the correct full image from the original and result alternatives", () => {
		sliderState.view = "slider";
		const tree = BeforeAfterSlider(sliderProps);
		const buttons = findElements(tree, "button");
		const showOriginal = buttonNamed(buttons, "Show original");
		const showResult = buttonNamed(buttons, "Show result");

		showOriginal.props.onClick();
		expect(sliderState.position).toBe(100);
		expect(renderSlider()).toContain('style="clip-path:inset(0 0% 0 0)"');
		expect(clippedLayer(renderSlider())).toContain('alt="Original source image"');

		showResult.props.onClick();
		expect(sliderState.position).toBe(0);
		expect(renderSlider()).toContain('style="clip-path:inset(0 100% 0 0)"');
		expect(renderSlider().indexOf('alt="Edited result image"')).toBeLessThan(
			renderSlider().indexOf('style="clip-path:inset(0 100% 0 0)"'),
		);
	});
});

const sliderProps = {
	beforeUrl: "https://signed.test/input",
	afterUrl: "https://signed.test/output",
	beforeAlt: "Original source image",
	afterAlt: "Edited result image",
	controlLabel: "Compare original and edited image",
	sideBySideLabel: "Side by side",
	sliderLabel: "Slider",
	enlargeOriginalLabel: "Enlarge original",
	enlargeResultLabel: "Enlarge result",
	closeLabel: "Close enlarged image",
	showOriginalLabel: "Show original",
	showResultLabel: "Show result",
	beforeLabel: "Original",
	afterLabel: "Result",
};

function renderSlider() {
	return renderToStaticMarkup(<BeforeAfterSlider {...sliderProps} />);
}

function clippedLayer(markup: string) {
	const styleStart = markup.indexOf('style="clip-path:');
	const layerStart = markup.lastIndexOf("<button", styleStart);
	const contentStart = markup.indexOf(">", styleStart) + 1;
	const layerEnd = markup.indexOf("</button>", contentStart);
	return markup.slice(layerStart, layerEnd);
}

function findElements(node: React.ReactNode, type: string): React.ReactElement[] {
	if (Array.isArray(node)) return node.flatMap((child) => findElements(child, type));
	if (!React.isValidElement(node)) return [];
	const props = node.props as { children?: React.ReactNode };
	return [...(node.type === type ? [node] : []), ...findElements(props.children, type)];
}

function buttonNamed(buttons: React.ReactElement[], name: string) {
	const button = buttons.find(
		(candidate) => (candidate.props as { children?: React.ReactNode }).children === name,
	);
	if (!button) throw new Error(`Missing ${name} button`);
	return button as React.ReactElement<{ onClick(): void }>;
}
