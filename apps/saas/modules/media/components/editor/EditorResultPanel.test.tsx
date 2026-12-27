import { skipToken } from "@tanstack/react-query";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	jobQuery: {} as Record<string, unknown>,
	buttons: new Map<string, () => void>(),
	useQuery: vi.fn(),
	getAssetAccessUrl: vi.fn(),
	ownerId: "owner-1",
}));

vi.mock("@repo/ui/components/alert", () => ({
	Alert: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
	AlertDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
}));
vi.mock("@repo/ui/components/badge", () => ({
	Badge: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("@repo/ui/components/button", () => ({
	Button: ({
		children,
		render,
		onClick,
	}: {
		children: React.ReactNode;
		render?: (props: { children: React.ReactNode }) => React.ReactNode;
		onClick?: () => void;
	}) => {
		if (typeof children === "string" && onClick) mocks.buttons.set(children, onClick);
		return render ? render({ children }) : <button>{children}</button>;
	},
}));
vi.mock("@repo/ui/components/progress", () => ({ Progress: () => <div /> }));
vi.mock("@shared/lib/orpc-client", () => ({
	orpcClient: {
		media: {
			cancelGeneration: vi.fn(),
			getAssetAccessUrl: mocks.getAssetAccessUrl,
		},
	},
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-query")>()),
	useQuery: mocks.useQuery,
}));
vi.mock("@auth/hooks/use-session", () => ({
	useSession: () => ({ user: { id: mocks.ownerId } }),
}));
vi.mock("next/link", () => ({
	default: ({ children, href }: { children: React.ReactNode; href: string }) => (
		<a href={href}>{children}</a>
	),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next-intl", () => ({
	useTranslations: () => (key: string, values?: { credits?: string }) => {
		if (key === "creditAmount") return `${values?.credits} credits`;
		const translations: Record<string, string> = {
			unavailableTitle: "This edit is unavailable",
			unavailableDescription: "The selected creation cannot be opened in this editor.",
			download: "Download",
			editAgain: "Edit again",
			cancel: "Cancel",
			new: "New edit",
			details: "View details",
			loading: "Loading",
		};
		return translations[key] ?? key;
	},
}));
vi.mock("../../hooks/use-job", () => ({ useJob: () => mocks.jobQuery }));
vi.mock("../GenerationDurationEstimate", () => ({
	GenerationDurationEstimate: () => <div data-testid="generation-duration-estimate" />,
}));

import { ToolPromptProvider } from "../../lib/tool-prompt-context";
import { EditorResultPanel } from "./EditorResultPanel";
import { LocalReferencePreview } from "./local-reference-preview";

describe("EditorResultPanel", () => {
	it.each([
		["RESERVED", false],
		["DISPATCH_QUEUED", false],
		["SUBMITTING", false],
		["PROVIDER_PENDING", true],
		["PROVIDER_RUNNING", true],
		["NEEDS_RECONCILIATION", false],
		["FINALIZING", false],
		["SUCCEEDED", false],
	] as const)(
		"only looks up completed durations during model execution (%s)",
		(status, visible) => {
			mocks.jobQuery = { data: { ...imageJob(), status, assets: [] } };
			const html = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
			expect(html.includes("generation-duration-estimate")).toBe(visible);
		},
	);
	it("allows another photo for a successful private edit and shares only an exact public look", () => {
		const markup = (prompt: string) => {
			mocks.jobQuery = {
				data: { ...imageJob(), input: { kind: "image-to-image", prompt } },
				isError: false,
			};
			return renderToStaticMarkup(
				<EditorResultPanel jobId="job-1" onNew={vi.fn()} onPhotoAction={vi.fn()} />,
			);
		};
		const custom = markup("watercolor with private additions");
		expect(custom).toContain("another");
		expect(custom).not.toContain(">share<");
		expect(markup("watercolor")).toContain("share");
	});
	it.each(["image/gif", "image/svg+xml"])(
		"previews and downloads %s without offering incompatible raster-input actions",
		(mimeType) => {
			mocks.jobQuery = {
				data: imageJob({
					productKey: "image-gpt-image-2-6-flare",
					skuKey: "gpt-image-2-6-flare-1k",
					aspectRatio: "1:1",
					outputMimeType: mimeType,
				}),
				isError: false,
			};
			const markup = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
			expect(markup).toContain('src="https://private.test/inline"');
			expect(markup).toContain("Download");
			expect(markup).not.toContain("Edit again");
			expect(markup).not.toContain("/photo-to-coloring-page?");
			expect(markup).not.toContain("/video-templates?asset=");
		},
	);
	it("offers only a coloring-page entry with the selected output outside the tool", () => {
		const markup = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
		expect(markup).toContain('href="/photo-to-coloring-page?asset=asset-output#image-editor"');
		expect(markup).not.toContain("/photo-to-coloring-page?asset=asset-input");
		expect(markup).not.toMatch(/US Letter|<select|Print \/ Save PDF/);
	});
	it("keeps paper settings inside the tool workspace", () => {
		const markup = renderToStaticMarkup(
			<ToolPromptProvider initialPrompt="Coloring instruction" allowPrinting>
				<EditorResultPanel jobId="job-1" onNew={vi.fn()} />
			</ToolPromptProvider>,
		);
		expect(markup).toContain("US Letter");
		expect(markup).toContain('value="a4"');
		expect(markup).not.toContain('href="/photo-to-coloring-page?');
	});
	it("does not offer a tool handoff before an output is ready", () => {
		mocks.jobQuery = { data: { ...imageJob(), status: "RUNNING", assets: [] }, isError: false };
		expect(renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />)).not.toContain(
			"/photo-to-coloring-page?",
		);
	});
	it("renders the authorized inline preview immediately without waiting for an access query", () => {
		mocks.jobQuery = {
			data: {
				...imageJob(),
				status: "FINALIZING",
				inputAssets: [],
				inputReferenceState: "EXPIRED",
				assets: [
					{
						id: "asset-output",
						mimeType: "image/png",
						contentVersion: "content-1",
						visibleUntil: "2099-01-01T00:00:00Z",
						preview: { url: "https://private.test/inline", expiresAt: "2099-01-01T00:00:00Z" },
					},
				],
			},
			isError: false,
		};
		mocks.useQuery.mockReturnValue({ data: undefined, isError: false });
		const markup = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
		expect(markup).toContain('src="https://private.test/inline"');
		expect(markup).toContain("stages.ready");
		expect(markup).toContain("Edit again");
		expect(markup).toContain("Download");
		expect(mocks.useQuery).toHaveBeenCalledWith(expect.objectContaining({ queryFn: skipToken }));
		expect(mocks.getAssetAccessUrl).not.toHaveBeenCalled();
	});
	it("scopes original URLs to the current account and cancels obsolete access requests", async () => {
		mocks.jobQuery = { data: imageJob(), isError: false };
		renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
		expect(mocks.useQuery).toHaveBeenLastCalledWith(
			expect.objectContaining({ queryKey: ["media-asset-preview", "asset-input", "owner-1"] }),
		);

		mocks.ownerId = "owner-2";
		renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
		expect(mocks.useQuery).toHaveBeenLastCalledWith(
			expect.objectContaining({ queryKey: ["media-asset-preview", "asset-input", "owner-2"] }),
		);
		const { signal } = new AbortController();
		await mocks.useQuery.mock.lastCall![0].queryFn({ signal });
		expect(mocks.getAssetAccessUrl).toHaveBeenCalledWith(
			{ assetId: "asset-input", disposition: "inline" },
			{ signal },
		);
	});
	it.each(["NOT_FOUND", "UNAUTHORIZED", "PRECONDITION_FAILED", "FORBIDDEN"])(
		"does not retry or display a previous comparison URL after %s",
		(code) => {
			mocks.jobQuery = { data: imageJob(), isError: false };
			const error = { code };
			mocks.useQuery.mockReturnValue({ data: { url: "revoked-url" }, isError: true, error });
			const html = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
			expect(html).not.toContain("revoked-url");
			const { retry } = mocks.useQuery.mock.lastCall![0];
			expect(retry(0, error)).toBe(false);
			expect(retry(0, new Error("network"))).toBe(true);
			expect(retry(1, new Error("network"))).toBe(false);
		},
	);
	it.each([
		"current",
		"different file",
		"different account",
		"expired",
		"reused output",
		"revoked",
	])("limits local before/after comparison to the authorized input: %s", (reason) => {
		const job = imageJob();
		if (reason === "expired") job.inputAssets[0]!.visibleUntil = 0;
		if (reason === "reused output") job.inputAssets[0]!.kind = "OUTPUT";
		if (reason === "revoked") job.inputAssets = [];
		mocks.jobQuery = { data: { ...job, inputReferenceState: "READY" }, isError: false };
		const preview = {
			ownerId: reason === "different account" ? "owner-2" : "owner-1",
			assetId: reason === "different file" ? "asset-other" : "asset-input",
			url: "blob:normalized",
		};
		mocks.useQuery.mockReturnValue({ data: { url: "https://private.test/original" } });
		const html = renderToStaticMarkup(
			<LocalReferencePreview value={[preview, vi.fn()]}>
				<EditorResultPanel jobId="job-1" onNew={vi.fn()} />
			</LocalReferencePreview>,
		);
		expect(html.includes("blob:normalized")).toBe(reason === "current");
		const remote = ["different file", "different account", "reused output"].includes(reason);
		expect(html.includes("https://private.test/original")).toBe(remote);
		expect(mocks.useQuery.mock.lastCall![0].enabled).toBe(remote);
		expect(html).toContain('src="https://private.test/inline"');
	});
	it.each(["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND", "PRECONDITION_FAILED"])(
		"removes cached original comparison on an explicit %s while preserving the authorized output",
		(code) => {
			mocks.jobQuery = { data: imageJob(), isError: false };
			mocks.useQuery.mockReturnValue({
				data: { url: "https://private.test/original" },
				isError: true,
				error: { code },
			});
			const markup = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
			expect(markup).toContain('src="https://private.test/inline"');
			expect(markup).not.toContain('src="https://private.test/original"');
			expect(markup).not.toContain('type="range"');
			expect(markup).toContain("Download");
		},
	);
	it("keeps an already authorized original after a temporary network error or URL expiry", () => {
		mocks.jobQuery = { data: imageJob(), isError: false };
		mocks.useQuery.mockReturnValue({
			data: { url: "https://private.test/original", expiresAt: "2000-01-01T00:00:00Z" },
			isError: true,
			error: new TypeError("Network request failed"),
		});
		const markup = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
		expect(markup).toContain('src="https://private.test/inline"');
		expect(markup).toContain('src="https://private.test/original"');
		expect(markup).toContain('data-comparison-view="side-by-side"');
	});
	it.each(["text-to-image", "image-to-image"])(
		"never fetches a second output signature for %s",
		(kind) => {
			mocks.jobQuery = {
				data: {
					...imageJob(),
					input: { kind },
					...(kind === "text-to-image" ? { inputAssets: [] } : {}),
				},
			};
			const markup = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
			expect(markup).toContain('src="https://private.test/inline"');
			expect(
				mocks.useQuery.mock.calls
					.filter(([options]) => options.queryFn !== skipToken)
					.map(([options]) => options.queryKey[1]),
			).toEqual(kind === "text-to-image" ? [] : ["asset-input"]);
			expect(mocks.getAssetAccessUrl).not.toHaveBeenCalled();
		},
	);
	it("offers retry for a settled technical failure and not an unsettled one", () => {
		const data = {
			...imageJob(),
			status: "FAILED",
			failureReason: "GENERATION_TIMEOUT",
			assets: [],
			creditsCharged: "0",
			creditsReleased: "0",
			canRetry: false,
		};
		mocks.jobQuery = { data, isError: false };
		expect(renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />)).not.toContain(
			"<button>retry · 4 credits</button>",
		);
		mocks.jobQuery = {
			data: { ...data, creditsReleased: data.creditsReserved, canRetry: true },
			isError: false,
		};
		const markup = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
		expect(markup).toContain("<button>retry · 4 credits</button>");
		expect(markup).toContain("creditSummaryReturned");
		expect(markup).not.toContain("failureHelp");
	});
	it.each([
		["Other free text", "image-to-image", false],
		["Guitar figurine", "text-to-image", false],
		["Guitar figurine", "image-to-image", true],
	])(
		"only retries a historical request matching the active preset and photo (%s, %s)",
		(prompt, kind, expected) => {
			mocks.jobQuery = {
				data: {
					...imageJob({ aspectRatio: "1:1" }),
					canRetry: true,
					status: "FAILED",
					assets: [],
					input: { prompt, kind, sourceAssetId: kind === "image-to-image" ? "owned-input" : null },
				},
				isError: false,
			};
			const html = renderToStaticMarkup(
				<ToolPromptProvider
					initialPrompt="Guitar figurine"
					initialAspectRatio="1:1"
					requireReference
					lockAspectRatio
					rasterOnly
					presetOnly
				>
					<EditorResultPanel jobId="job-1" onNew={vi.fn()} />
				</ToolPromptProvider>,
			);
			expect(html.includes("<button>retry · 4 credits</button>")).toBe(expected);
		},
	);
	it("keeps completed outputs available after the temporary input expires", () => {
		mocks.jobQuery = {
			data: { ...imageJob(), status: "SUCCEEDED", inputAssets: [], inputReferenceState: "EXPIRED" },
			isError: false,
		};
		const markup = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
		expect(markup).toContain('src="https://private.test/inline"');
		expect(markup).toContain("Download");
		expect(markup).toContain("Edit again");
		expect(markup).not.toContain("This edit is unavailable");
	});
	it.each(["text-to-image", "image-to-image"])(
		"shows and downloads an approved %s output before credits settle",
		(kind) => {
			mocks.jobQuery = {
				data: {
					...imageJob(),
					status: "FINALIZING",
					creditsCharged: "0",
					input: { kind },
					...(kind === "text-to-image" ? { inputAssets: [] } : {}),
				},
				isError: false,
			};
			const markup = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
			expect(markup).toContain('src="https://private.test/inline"');
			expect(markup).toContain("stages.ready");
			expect(markup).toContain("Download");
			expect(markup).toContain("creditSummaryFinalizing");
			expect(markup).not.toContain("creditSummarySucceeded");
			expect(markup).toContain("Edit again");
		},
	);

	it("keeps the result hidden while output verification is pending", () => {
		mocks.jobQuery = {
			data: { ...imageJob(), status: "FINALIZING", creditsCharged: "0", assets: [] },
			isError: false,
		};
		const markup = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
		expect(markup).toContain("stages.finishing");
		expect(markup).not.toContain("Download");
		expect(mocks.useQuery).not.toHaveBeenCalled();
	});

	it("keeps canceled credits pending until settlement confirms the refund", () => {
		const data = {
			...imageJob(),
			status: "CANCELED",
			creditsCharged: "0",
			creditsReleased: "0",
			assets: [],
		};
		mocks.jobQuery = { data, isError: false };
		const pending = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
		expect(pending).toContain("creditSummaryReserved");
		expect(pending).not.toContain("creditSummaryReturned");

		mocks.jobQuery = { data: { ...data, creditsReleased: data.creditsReserved }, isError: false };
		const settled = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
		expect(settled).toContain("creditSummaryReturned");
		expect(settled).not.toContain("creditSummaryReserved");
	});

	it("shows the provider rejection without describing the edit as still running", () => {
		mocks.jobQuery = {
			data: {
				...imageJob(),
				status: "FAILED",
				failureReason: "CONTENT_NOT_ALLOWED",
				failureCode: "PROVIDER_POLICY_REJECTED_BILLING_PENDING",
				creditsCharged: "0",
				creditsReleased: "0",
				assets: [],
			},
			isError: false,
		};
		const markup = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
		expect(markup).toContain("summary.providerBlocked");
		expect(markup).toContain("billing.pending");
		expect(markup).toContain("next.providerBillingPending");
		expect(markup).not.toMatch(/creditSummaryReserved|creditSummaryReturned/);
	});

	it("shows the charged outcome instead of promising all failed-job credits were returned", () => {
		mocks.jobQuery = {
			data: {
				...imageJob(),
				status: "FAILED",
				failureReason: "CONTENT_NOT_ALLOWED",
				moderationBilling: "CHARGED",
				assets: [],
			},
			isError: false,
		};
		const markup = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
		expect(markup).toContain("billing.charged");
		expect(markup).toContain("creditSummarySucceeded");
		expect(markup).not.toContain("creditSummaryReturned");
		expect(markup).not.toContain("Download");
	});
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.buttons.clear();
		mocks.ownerId = "owner-1";
		mocks.useQuery.mockReturnValue({ data: undefined, isError: false });
		mocks.jobQuery = { data: imageJob(), isError: false, error: null, refetch: vi.fn() };
	});

	it("puts the authorized result and download before secondary actions and the receipt", () => {
		const html = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
		expect(html).toContain("data-result-preview");
		expect(html.indexOf("data-result-preview")).toBeLessThan(html.indexOf("Download"));
		expect(html.indexOf("Download")).toBeLessThan(html.indexOf("Edit again"));
		expect(html.indexOf("Download")).toBeLessThan(html.indexOf("creditSummarySucceeded"));
	});

	it("offers a private preview refresh instead of waiting forever when a URL is missing", () => {
		const job = imageJob();
		const refetch = vi.fn().mockResolvedValue({ data: job });
		const onNew = vi.fn();
		mocks.jobQuery = { data: { ...job, assets: [{ ...job.assets[0], preview: null }] }, refetch };
		const html = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={onNew} />);
		expect(html).toContain("refreshExplanation");
		expect(html).toContain("Download");
		expect(html).not.toMatch(/Loading|aria-busy="true"|private.test/);
		expect(refetch).not.toHaveBeenCalled();
		mocks.buttons.get("reloadPreview")!();
		expect(refetch).toHaveBeenCalledOnce();
		expect(onNew).not.toHaveBeenCalled();
		expect(mocks.getAssetAccessUrl).not.toHaveBeenCalled();
	});

	it("does not offer preview renewal past the visibility deadline", () => {
		const job = imageJob();
		job.assets[0]!.visibleUntil = "2000-01-01T00:00:00Z";
		mocks.jobQuery = { data: job, refetch: vi.fn() };
		const html = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
		expect(html).toContain("comparisonUnavailable");
		expect(html).not.toMatch(/reloadPreview|private.test/);
	});

	it("can refresh an interrupted status read without starting another job", () => {
		const refetch = vi.fn();
		const onNew = vi.fn();
		mocks.jobQuery = { isError: true, isEnabled: true, error: new TypeError("network"), refetch };
		const html = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={onNew} />);
		expect(html).toContain("refreshExplanation");
		expect(html).not.toMatch(/network|Download/);
		mocks.buttons.get("refreshStatus")!();
		expect(refetch).toHaveBeenCalledOnce();
		expect(onNew).not.toHaveBeenCalled();
	});

	it.each(["NOT_FOUND", "UNAUTHORIZED", "FORBIDDEN"])(
		"does not offer a status refresh after %s",
		(code) => {
			mocks.jobQuery = { isError: true, isEnabled: true, error: { code }, refetch: vi.fn() };
			const html = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);
			expect(html).toContain("This edit is unavailable");
			expect(html).not.toMatch(/refreshStatus|Download/);
		},
	);

	it.each([
		["a legacy product", "video-fast", "video/mp4", "video/mp4"],
		["a retired product", "image-fast", "image/png", "image/png"],
		["a non-image input binding", "image-gpt-image-2", "video/mp4", "image/png"],
		["a non-image output binding", "image-seedream-5-pro", "image/png", "video/mp4"],
	])(
		"keeps %s in a generic read-only unavailable state",
		(_case, productKey, inputMimeType, outputMimeType) => {
			mocks.jobQuery = {
				data: imageJob({ productKey, inputMimeType, outputMimeType, canCancel: true }),
				isError: false,
				error: null,
				refetch: vi.fn(),
			};

			const markup = renderToStaticMarkup(<EditorResultPanel jobId="job-legacy" onNew={vi.fn()} />);
			const visibleText = markup.replaceAll(/<[^>]+>/g, " ");

			expect(visibleText).toContain("This edit is unavailable");
			expect(visibleText).toContain("View details");
			expect(visibleText).not.toMatch(/download|edit again|cancel|new edit/i);
			expect(visibleText).not.toMatch(/video|image-fast|image-quality|provider|model|kie/i);
			expect(markup).toContain('href="/history/job-legacy"');
			expect(mocks.useQuery).not.toHaveBeenCalled();
		},
	);

	it("renders a stable unavailable state for missing or cross-tenant job errors", () => {
		mocks.jobQuery = {
			data: undefined,
			isError: true,
			error: new Error("NOT_FOUND provider-secret raw response"),
			refetch: vi.fn(),
		};

		const markup = renderToStaticMarkup(<EditorResultPanel jobId="job-hidden" onNew={vi.fn()} />);
		const visibleText = markup.replaceAll(/<[^>]+>/g, " ");

		expect(visibleText).toContain("This edit is unavailable");
		expect(visibleText).not.toMatch(/loading|not_found|provider-secret|raw response/i);
		expect(markup).not.toContain('aria-busy="true"');
		expect(mocks.useQuery).not.toHaveBeenCalled();
	});

	it("does not open a current product result when its public SKU selection is unvalidated", () => {
		mocks.jobQuery = {
			data: imageJob({ skuKey: "private-route-model", aspectRatio: "16:9" }),
			isError: false,
			error: null,
			refetch: vi.fn(),
		};

		const markup = renderToStaticMarkup(<EditorResultPanel jobId="job-invalid" onNew={vi.fn()} />);
		const visibleText = markup.replaceAll(/<[^>]+>/g, " ");
		expect(visibleText).toContain("This edit is unavailable");
		expect(visibleText).not.toMatch(/private-route-model|download|edit again/i);
	});

	it("continues a successful version with its exact output and parent job", () => {
		const markup = renderToStaticMarkup(<EditorResultPanel jobId="job-1" onNew={vi.fn()} />);

		expect(markup).toContain('href="/create?asset=asset-output&amp;parentJob=job-1"');
		expect(markup).toContain("Edit again");
	});

	it.each([true, false])(
		"requests only the original portrait for another animal when available (%s)",
		(available) => {
			const data = imageJob({ aspectRatio: "9:16" });
			mocks.jobQuery = {
				data: available ? data : { ...data, inputAssets: [], inputReferenceState: "EXPIRED" },
			};
			const html = renderToStaticMarkup(
				<ToolPromptProvider
					initialPrompt="Fox"
					returnPath="/what-animal-do-i-look-like-ai"
					returnLook="fox"
					presetOnly
				>
					<EditorResultPanel jobId="job-1" onNew={vi.fn()} />
				</ToolPromptProvider>,
			);
			expect(html).toContain("Download");
			expect(html).toContain(available ? "Try another animal" : "Choose a new photo");
			expect(html).toContain(
				available
					? 'href="/what-animal-do-i-look-like-ai?reuseJob=job-1#image-editor"'
					: 'href="/what-animal-do-i-look-like-ai#image-editor"',
			);
			expect(html).not.toContain("/what-animal-do-i-look-like-ai?asset=");
		},
	);

	it("shows a text-generated image and starts a new reference edit without a nonexistent parent session", () => {
		mocks.jobQuery = {
			data: { ...imageJob(), input: { kind: "text-to-image" }, inputAssets: [] },
			isError: false,
		};
		const markup = renderToStaticMarkup(<EditorResultPanel jobId="job-text" onNew={vi.fn()} />);
		expect(markup).toContain('src="https://private.test/inline"');
		expect(markup).toContain('href="/create?asset=asset-output&amp;reuseJob=job-text"');
		expect(markup).toContain("Download");
		expect(markup).not.toContain("This edit is unavailable");
		expect(markup).not.toContain("parentJob=");
	});
});

function imageJob({
	productKey = "image-gpt-image-2",
	inputMimeType = "image/png",
	outputMimeType = "image/png",
	canCancel = false,
	skuKey = "gpt-image-2-4k",
	aspectRatio = "16:9",
}: {
	productKey?: string;
	inputMimeType?: string;
	outputMimeType?: string;
	canCancel?: boolean;
	skuKey?: string | null;
	aspectRatio?: string | null;
} = {}) {
	return {
		id: "job-1",
		productKey,
		skuKey,
		aspectRatio,
		status: "SUCCEEDED",
		progress: null,
		creditsReserved: "4",
		creditsCharged: "4",
		creditsReleased: "0",
		failureReason: null,
		canCancel,
		inputAssets: [
			{
				id: "asset-input",
				kind: "INPUT",
				mimeType: inputMimeType,
				visibleUntil: Date.parse("2099-01-01T00:00:00Z"),
			},
		],
		assets: [
			{
				id: "asset-output",
				mimeType: outputMimeType,
				contentVersion: "content-1",
				visibleUntil: "2099-01-01T00:00:00Z",
				preview: { url: "https://private.test/inline", expiresAt: "2099-01-01T00:00:00Z" },
			},
		],
	};
}
