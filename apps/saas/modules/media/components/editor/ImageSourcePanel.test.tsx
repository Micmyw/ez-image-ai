import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import messages from "../../../../../../packages/i18n/translations/en/saas.json";
import frenchMessages from "../../../../../../packages/i18n/translations/fr/saas.json";

let activeMessages = messages;
vi.mock("@payments/components/SubscriptionCompensation", () => ({
	SubscriptionCompensationDialog: (props: { enabled: boolean }) => {
		mocks.compensation(props.enabled);
		return null;
	},
}));

const mocks = vi.hoisted(() => ({
	useQuery: vi.fn(),
	temporaryStatus: vi.fn(),
	compensation: vi.fn(),
	visible: true,
}));
vi.mock("@tanstack/react-query", () => ({ useQuery: mocks.useQuery, skipToken: Symbol() }));
vi.mock("@auth/hooks/use-session", () => ({ useSession: vi.fn() }));
vi.mock("../../hooks/use-page-visible", () => ({ usePageVisible: () => mocks.visible }));
vi.mock("../../hooks/use-temporary-reference-status", () => ({
	useTemporaryReferenceStatus: mocks.temporaryStatus,
}));
vi.mock("@shared/lib/orpc-client", () => ({
	orpcClient: { media: { getAssetAccessUrl: vi.fn() } },
}));
vi.mock("../MediaUploader", () => ({ MediaUploader: () => <div /> }));
vi.mock("@repo/ui/components/button", () => ({
	Button: ({ children }: { children: React.ReactNode }) => <button>{children}</button>,
}));
vi.mock("next-intl", () => ({
	useTranslations: (namespace: string) => (key: string) => {
		let value: unknown = activeMessages;
		for (const part of `${namespace}.${key}`.split("."))
			value = (value as Record<string, unknown>)[part];
		return value;
	},
}));

import { ImageSourcePanel } from "./ImageSourcePanel";

describe("private input safety feedback", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.visible = true;
		mocks.temporaryStatus.mockReturnValue({ data: undefined, error: null });
	});
	it("pauses hidden reads, backs off on errors and stops using an expired grant", () => {
		mocks.useQuery.mockReturnValue({});
		const panel = (
			<ImageSourcePanel
				ownerId="owner"
				sourceAssetId="input"
				onChange={vi.fn()}
				onReadyChange={vi.fn()}
			/>
		);
		mocks.visible = false;
		renderToStaticMarkup(panel);
		const paused = mocks.useQuery.mock.lastCall![0];
		expect(paused.enabled).toBe(false);
		expect(paused.refetchInterval({ state: {} })).toBe(false);
		mocks.visible = true;
		renderToStaticMarkup(panel);
		const options = mocks.useQuery.mock.lastCall![0];
		const now = Date.now();
		const staleAfter = (ms: number) =>
			options.staleTime({
				state: { data: { expiresAt: new Date(now + ms).toISOString() }, dataUpdatedAt: now },
			});
		expect(staleAfter(300000)).toBe(240000);
		expect(staleAfter(15000)).toBe(10000);
		expect(staleAfter(-1)).toBe(0);
		expect(
			options.refetchInterval({ state: { error: new Error("offline"), errorUpdateCount: 6 } }),
		).toBe(10000);
		expect(
			options.refetchInterval({
				state: { data: { url: "old" }, error: new Error("ASSET_SAFETY_PENDING") },
			}),
		).toBe(2000);
	});
	it.each([
		[true, true],
		[true, false],
		[false, true],
	])("polls only for an active (%s) and visible (%s) composer", (active, visible) => {
		mocks.visible = visible;
		const watching = active && visible;
		mocks.useQuery.mockReturnValue({});
		const source = {
			ownerId: "owner",
			sourceAssetId: "private-input",
			onChange: vi.fn(),
			onReadyChange: vi.fn(),
			active,
		};
		renderToStaticMarkup(
			<ImageSourcePanel
				{...source}
				temporaryReference={{
					assetId: "private-input",
					token: "signed-reference",
					expiresAt: new Date(Date.now() + 60000).toISOString(),
				}}
			/>,
		);
		expect(mocks.temporaryStatus).toHaveBeenCalledWith(
			expect.objectContaining({ enabled: watching }),
		);
		expect(mocks.useQuery.mock.calls.at(-1)![0].enabled).toBe(false);
		renderToStaticMarkup(<ImageSourcePanel {...source} />);
		const preview = mocks.useQuery.mock.calls.at(-1)![0];
		expect(preview.enabled).toBe(watching);
		expect(preview.queryKey).toEqual(["media-asset-preview", "private-input", "owner"]);
		expect(preview.refetchInterval({ state: {} })).toBe(watching ? 2_000 : false);
	});
	it("waits for the owner before requesting or showing a private URL", () => {
		mocks.useQuery.mockReturnValue({ data: { url: "private-preview" } });
		const markup = renderToStaticMarkup(
			<ImageSourcePanel sourceAssetId="private-input" onChange={vi.fn()} onReadyChange={vi.fn()} />,
		);
		const options = mocks.useQuery.mock.calls.at(-1)![0];
		expect(options.enabled).toBe(false);
		expect(options.refetchInterval({ state: {} })).toBe(false);
		expect(markup).not.toContain("private-preview");
	});
	it.each(["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND"])(
		"stops preview queries after %s without claiming compensation",
		(code) => {
			const error = { code };
			mocks.useQuery.mockReturnValue({ isError: true, error });
			const markup = renderToStaticMarkup(
				<ImageSourcePanel
					ownerId="owner"
					sourceAssetId="private-input"
					onChange={vi.fn()}
					onReadyChange={vi.fn()}
				/>,
			);
			expect(markup).not.toContain("<img");
			expect(mocks.useQuery.mock.calls.at(-1)![0].refetchInterval({ state: { error } })).toBe(
				false,
			);
			expect(mocks.compensation).toHaveBeenCalledWith(false);
		},
	);
	it.each([messages, frenchMessages])(
		"renders the visible preparation status in the account locale",
		(locale) => {
			activeMessages = locale;
			mocks.useQuery.mockReturnValue({ isError: true, error: new Error("ASSET_SAFETY_PENDING") });
			try {
				const markup = renderToStaticMarkup(
					<ImageSourcePanel
						compact
						ownerId="owner"
						sourceAssetId="private-input"
						onChange={vi.fn()}
						onReadyChange={vi.fn()}
					/>,
				);
				expect(markup).toContain(locale.media.editor.source.checking);
				expect(markup).not.toContain(`class="sr-only">${locale.media.editor.source.checking}`);
			} finally {
				activeMessages = messages;
			}
		},
	);
	it("hides a cached preview after the safety check rejects access", () => {
		mocks.useQuery.mockReturnValue({
			isError: true,
			error: new Error("ASSET_CONTENT_NOT_ALLOWED"),
			data: { url: "https://private.test/previous-preview" },
		});
		const markup = renderToStaticMarkup(
			<ImageSourcePanel
				ownerId="owner"
				sourceAssetId="private-input"
				onChange={vi.fn()}
				onReadyChange={vi.fn()}
			/>,
		);
		expect(markup).not.toContain("previous-preview");
		expect(markup).not.toContain("<img");
	});
	it.each(["ASSET_CONTENT_NOT_ALLOWED", "ASSET_SAFETY_UNAVAILABLE"])(
		"stops polling and shows a readable no-charge message for %s",
		(code) => {
			const error = new Error(code);
			mocks.useQuery.mockReturnValue({ isError: true, error });
			const markup = renderToStaticMarkup(
				<ImageSourcePanel
					ownerId="owner"
					sourceAssetId="private-input"
					compact
					onChange={vi.fn()}
					onReadyChange={vi.fn()}
				/>,
			);
			expect(markup).toContain('role="alert"');
			expect(markup).toContain("No generation credits were charged.");
			expect(markup).not.toContain(code);
			expect(markup).not.toContain("<img");
			const options = mocks.useQuery.mock.calls.at(-1)![0];
			expect(options.refetchInterval({ state: { error } })).toBe(false);
			expect(options.refetchInterval({ state: { error: new Error("ASSET_SAFETY_PENDING") } })).toBe(
				2000,
			);
		},
	);
	it.each([messages, frenchMessages])(
		"shows upload pre-review progress without waiting for Generate",
		(locale) => {
			activeMessages = locale;
			mocks.useQuery.mockReturnValue({});
			mocks.temporaryStatus.mockReturnValue({
				data: { status: "PENDING", moderationReason: null },
				error: null,
			});
			try {
				const markup = renderToStaticMarkup(
					<ImageSourcePanel
						ownerId="owner"
						sourceAssetId="private-input"
						temporaryReference={{
							assetId: "private-input",
							token: "signed-reference",
							expiresAt: new Date(Date.now() + 60000).toISOString(),
						}}
						onChange={vi.fn()}
						onReadyChange={vi.fn()}
					/>,
				);
				expect(markup).toContain(locale.media.editor.source.checking);
				expect(markup).not.toContain(locale.media.editor.source.uploadedForGeneration);
				expect(markup).not.toContain('role="alert"');
			} finally {
				activeMessages = messages;
			}
		},
	);
	it("keeps the replacement action without repeating the active job's rejection or billing", () => {
		mocks.useQuery.mockReturnValue({});
		mocks.temporaryStatus.mockReturnValue({
			blockedInJob: true,
			data: { status: "REJECTED", moderationReason: null },
		});
		const markup = renderToStaticMarkup(
			<ImageSourcePanel
				compact
				presentation="composer"
				ownerId="owner"
				sourceAssetId="private-input"
				temporaryReference={{
					assetId: "private-input",
					token: "signed-reference",
					expiresAt: new Date(Date.now() + 60000).toISOString(),
				}}
				onChange={vi.fn()}
				onReadyChange={vi.fn()}
			/>,
		);
		expect(markup).toContain(messages.media.safety.replaceImage);
		expect(markup.split(messages.media.editor.source.unavailable)).toHaveLength(2);
		expect(markup).not.toContain(messages.media.safety.billing.beforeGeneration);
		expect(markup).not.toContain('role="alert"');
		expect(markup).not.toContain("<img");
	});
	it.each(["REJECTED", "UNAVAILABLE"])(
		"shows %s before Generate without leaking provider diagnostics",
		(status) => {
			mocks.useQuery.mockReturnValue({});
			mocks.temporaryStatus.mockReturnValue({
				data: { status, moderationReason: status === "REJECTED" ? "sexualContent" : null },
				error: null,
			});
			const markup = renderToStaticMarkup(
				<ImageSourcePanel
					ownerId="owner"
					sourceAssetId="private-input"
					temporaryReference={{
						assetId: "private-input",
						token: "signed-reference",
						expiresAt: new Date(Date.now() + 60000).toISOString(),
					}}
					onChange={vi.fn()}
					onReadyChange={vi.fn()}
				/>,
			);
			expect(markup).toContain('role="alert"');
			expect(markup).toContain(
				messages.media.safety.titles[status === "REJECTED" ? "input" : "unavailable"].replaceAll(
					"'",
					"&#x27;",
				),
			);
			expect(markup).toContain(messages.media.safety.billing.beforeGeneration);
			expect(markup).not.toContain("signed-reference");
			expect(markup).not.toContain("<img");
		},
	);
	it.each([messages, frenchMessages])(
		"explains a transient status-read error without declaring a content rejection",
		(locale) => {
			activeMessages = locale;
			mocks.useQuery.mockReturnValue({});
			mocks.temporaryStatus.mockReturnValue({ error: new Error("provider-secret-diagnostic") });
			try {
				const markup = renderToStaticMarkup(
					<ImageSourcePanel
						ownerId="owner"
						sourceAssetId="private-input"
						temporaryReference={{
							assetId: "private-input",
							token: "signed-reference",
							expiresAt: new Date(Date.now() + 60000).toISOString(),
						}}
						onChange={vi.fn()}
						onReadyChange={vi.fn()}
					/>,
				);
				expect(markup).toContain(locale.media.editor.source.reviewStatusUnavailable);
				expect(markup).not.toContain('role="alert"');
				expect(markup).not.toContain("provider-secret-diagnostic");
			} finally {
				activeMessages = messages;
			}
		},
	);
});
