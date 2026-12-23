import type { ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
const language = vi.hoisted(() => ({ locale: "en" }));
vi.mock("@auth/lib/server", () => ({ getSession: session }));
vi.mock("next/headers", () => ({
	headers: async () => new Headers({ "x-next-intl-locale": "en" }),
}));
vi.mock("@shared/lib/base-url", () => ({ getBaseUrl: () => "https://ezimageai.test" }));
vi.mock("next-intl/server", () => ({
	getTranslations: async () => (key: string) => key,
	getLocale: async () => language.locale,
}));
vi.mock("@shared/components/studio/StudioShell", () => ({
	StudioShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@shared/components/FeedbackRewardEntry", () => ({
	FeedbackRewardEntry: () => <aside data-feedback-reward-entry="" />,
}));
vi.mock("@shared/components/RegisteredWorkspaceBoundary", () => ({
	RegisteredWorkspaceBoundary: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@shared/components/MainAccountBoundary", () => ({
	MainAccountBoundary: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@media/components/editor/RegisteredEditor", () => ({
	RegisteredEditor: () => <div data-registered-editor="" />,
}));
vi.mock("./LandingGenerator", () => ({
	LandingGenerator: () => <div data-guest-editor="" />,
}));
vi.mock("./ImageToImageExamples", () => ({
	ImageToImageExamples: () => <section id="image-to-image-examples">Public examples</section>,
}));
vi.mock("../../public-content/components/PhotoIdeaRecommendations", () => ({
	PhotoIdeaRecommendations: () => null,
}));
vi.mock("../../public-content/components/PublicFooterLinks", () => ({
	PublicFooterLinks: () => null,
}));

import { ImageToImagePage } from "./ImageToImagePage";

describe("image-to-image page streaming", () => {
	beforeEach(() => {
		session.mockReset();
		language.locale = "en";
	});

	it("keeps the English single-photo editor distinct from the two-photo tool", async () => {
		session.mockResolvedValue(null);
		const stream = await renderToReadableStream(await ImageToImagePage({}));
		const html = await new Response(stream).text();
		expect(html).toContain("data-single-image-editor");
		expect(html.match(/<h1\b/g)).toHaveLength(1);
		expect(html).toContain("Image to Image <em>AI Generator</em>");
		expect(html).toContain("AI image to image generator");
		expect(html).toContain("first upload adds an editable suggestion");
		expect(html).toContain("leave the photo out and sign in");
		expect(html).toContain('href="/reference-image-editor"');
		expect(html.indexOf('href="/reference-image-editor"')).toBeLessThan(
			html.indexOf("data-guest-editor"),
		);
		expect(html).not.toContain("how.steps.upload");
		for (const key of ["portrait", "background", "style"]) {
			expect(html).toContain(`data-edit-exercise="${key}"`);
			for (const version of ["before", "after"])
				expect(html).toContain(`src="/images/image-to-image/${key}-${version}-`);
		}
		for (const prompt of ["lighting", "product", "watercolor"]) {
			expect(html).toContain(`Use the ${prompt} prompt`);
		}
	});

	it.each(["de", "es", "fr"])(
		"preserves the localized steps and guidance in %s",
		async (locale) => {
			language.locale = locale;
			session.mockResolvedValue(null);
			const stream = await renderToReadableStream(await ImageToImagePage({}));
			const html = await new Response(stream).text();
			expect(html).toContain("how.steps.upload.title");
			expect(html).toContain("guide.body");
			expect(html).toContain("faq.definition.question");
			expect(html).not.toMatch(
				/data-single-image-editor|data-edit-exercise|reference-image-editor/,
			);
		},
	);

	it("streams public copy and examples while the account session is still pending", async () => {
		let finishSession!: (value: unknown) => void;
		session.mockReturnValue(
			new Promise((resolve) => {
				finishSession = resolve;
			}),
		);
		const page = ImageToImagePage({});
		let pageReady = false;
		void page.then(() => {
			pageReady = true;
		});
		let stream: Awaited<ReturnType<typeof renderToReadableStream>> | undefined;
		let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
		try {
			// This fails if the page awaits the session before returning its Suspense boundary.
			await vi.waitFor(() => expect(pageReady).toBe(true));
			stream = await renderToReadableStream(await page);
			reader = stream.getReader();
			const decoder = new TextDecoder();
			let shell = "";
			while (!shell.includes("Public examples")) {
				const chunk = await reader.read();
				if (chunk.done) break;
				shell += decoder.decode(chunk.value, { stream: true });
			}
			expect(session).toHaveBeenCalledOnce();
			expect(shell).toContain("data-image-to-image-page");
			expect(shell).toContain("<h1");
			expect(shell).toContain("Public examples");
			expect(shell).toContain("data-feedback-reward-entry");
			expect(shell).toContain("loading");
			expect(shell).not.toContain("data-guest-editor");
			expect(shell).not.toContain("data-registered-editor");

			finishSession(null);
			let continuation = "";
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) break;
				continuation += decoder.decode(chunk.value, { stream: true });
			}
			expect(continuation).toContain("data-guest-editor");
		} finally {
			finishSession(null);
			await page;
			await stream?.allReady;
			reader?.releaseLock();
		}
	});
});
