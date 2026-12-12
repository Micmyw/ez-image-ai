import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { call } from "@orpc/server";
import { growthExperimentVariant } from "@repo/config/growth-experiments";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ session: vi.fn(), record: vi.fn(), report: vi.fn() }));
vi.mock("@repo/utils/lib/pvuv-server", () => ({ reportPvuvEvent: mocks.report }));
vi.mock("@repo/auth", () => ({ auth: { api: { getSession: mocks.session } } }));
vi.mock("@repo/database", () => ({ recordGrowthEvent: mocks.record }));
import { ingestGrowthEvent } from "./ingest";

const hash = `sha256:${"a".repeat(64)}`;
const input = {
	id: "d586d70e-d306-4000-8000-659c97bb6a81",
	event: {
		name: "purchase_clicked" as const,
		properties: { anonymousSessionHash: hash, productKind: "PLAN" as const },
	},
	path: "/pricing",
};
function invoke(body: unknown = input, values: Record<string, string> = {}) {
	return call(ingestGrowthEvent, body as typeof input, {
		context: {
			headers: new Headers({
				origin: "https://ezimageai.com",
				cookie: `consent=true; consent_version=2; ezpic_analytics_session=${hash}`,
				"user-agent": "Mozilla/5.0 iPhone Mobile",
				...values,
			}),
		},
	});
}
beforeEach(() => {
	mocks.report.mockReset();
	vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://ezimageai.com");
	mocks.session.mockReset().mockResolvedValue({
		user: { id: "customer", email: "user@example.test", role: "user", isAnonymous: false },
		session: {},
	});
	mocks.record.mockReset().mockResolvedValue({ accepted: true });
});
describe("consented first-party ingestion", () => {
	it("forwards only a recorded, visible result with a hashed task and consent, including a guest's PVUV visitor", async () => {
		const visitorId = "26a4d774-a7c9-44ad-a6ec-dfecfe13eb8d";
		const headers = {
			cookie: `consent=true; consent_version=2; ezpic_analytics_session=${hash}; _pv_id=${visitorId}`,
		};
		const body = {
			...input,
			path: "/create?job=private",
			event: {
				name: "generation_journey_observed_v1",
				properties: {
					anonymousSessionHash: hash,
					task_hash: hash,
					journey: { version: 1, stage: "result_visible" },
				},
			},
		};
		mocks.session.mockResolvedValue(null);
		await invoke(body, headers);
		expect(mocks.report).toHaveBeenCalledWith({
			name: "image_result_visible",
			visitorId,
			userId: undefined,
			key: "result-visible:" + hash,
			timestamp: expect.any(Number),
		});
		mocks.report.mockClear();
		await invoke(body, { cookie: "consent=false" });
		mocks.record.mockResolvedValueOnce({ accepted: false });
		await invoke(body, headers);
		mocks.session.mockResolvedValue({ user: { id: "admin", role: "admin" }, session: {} });
		await invoke(body, headers);
		expect(mocks.report).not.toHaveBeenCalled();
	});
	it.each([
		[
			"photo_example_selected",
			"/image-to-image",
			{ photoExample: "watercolor" },
			{ example: "watercolor", entry: "image_to_image" },
		],
		[
			"photo_example_selected",
			"/image-to-image",
			{ photoExample: "product_background" },
			{ example: "product_background", entry: "image_to_image" },
		],
		[
			"result_version_selected",
			"/create?job=private",
			{ resultVersion: "print" },
			{ version: "print" },
		],
	] as const)("sends only the public choice for %s", async (name, path, choice, props) => {
		await invoke({
			...input,
			path,
			event: { name, properties: { anonymousSessionHash: hash, ...choice } },
		});
		expect(mocks.report).toHaveBeenCalledWith({
			name,
			props,
			visitorId: undefined,
			userId: "customer",
			key: input.id,
			timestamp: expect.any(Number),
		});
	});

	it("includes the existing homepage watercolor action in the case funnel", async () => {
		await invoke({
			...input,
			path: "/",
			event: {
				name: "homepage_idea_selected",
				properties: {
					anonymousSessionHash: hash,
					homepageIdea: "watercolor",
					homepagePlacement: "showcase",
					status: "selected",
				},
			},
		});
		expect(mocks.report).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "photo_example_selected",
				props: { example: "watercolor", entry: "homepage" },
			}),
		);
	});

	it("requires explicit consent for outfit experiment measurements and only stores the assigned arm", async () => {
		const experiment = {
			experimentId: "editor-outfit-v1",
			variant: growthExperimentVariant("editor-outfit-v1", hash),
		};
		const body = {
			...input,
			path: "/create",
			event: { name: "experiment_exposed", properties: { anonymousSessionHash: hash, experiment } },
		};
		expect(
			await invoke(body, { cookie: `ezpic_analytics_session=${hash}`, "cf-ipcountry": "US" }),
		).toEqual({ accepted: false });
		expect(mocks.record).not.toHaveBeenCalled();
		expect(await invoke(body)).toEqual({ accepted: true });
		expect(mocks.record).toHaveBeenLastCalledWith(
			expect.objectContaining({ diagnostics: experiment }),
		);
	});
	it("stores only portrait-CTA dimensions and denies observations without analytics consent", async () => {
		const portraitPack = { placement: "public-page", cta: "draw", stage: "clicked" };
		const body = {
			...input,
			path: "/portrait-packs?lang=de&unused=sensitive",
			event: {
				name: "portrait_pack_observed",
				properties: { anonymousSessionHash: hash, portraitPack },
			},
		};
		expect(await invoke(body)).toEqual({ accepted: true });
		expect(mocks.record).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "portrait_pack_observed",
				path: "/portrait-packs",
				diagnostics: portraitPack,
			}),
		);
		mocks.record.mockClear();
		expect(await invoke(body, { cookie: "consent=false; consent_version=2" })).toEqual({
			accepted: false,
		});
		expect(
			await invoke(body, {
				cookie: `consent=regional; consent_version=2; ezpic_analytics_session=${hash}`,
			}),
		).toEqual({ accepted: false });
		expect(await invoke(body, { "sec-gpc": "1" })).toEqual({ accepted: false });
		expect(mocks.record).not.toHaveBeenCalled();
	});

	it("preserves hashed task linkage and latency buckets instead of dropping them", async () => {
		await invoke({
			...input,
			event: {
				name: "editor_generation_succeeded",
				properties: { anonymousSessionHash: hash, task_hash: hash, latencyBucket: "15-59s" },
			},
		});
		expect(mocks.record).toHaveBeenCalledWith(
			expect.objectContaining({ diagnostics: { task_hash: hash, latencyBucket: "15-59s" } }),
		);
	});
	it.each(["generate_clicked", "guest_draft_submit_started"])(
		"keeps %s as a browser observation, not a server confirmation",
		async (stage) => {
			const journey = {
				version: 1,
				stage,
				actionRef: "6d4d1ea9-00c7-41e9-891b-be44e97016e1",
			};
			await invoke({
				...input,
				event: {
					name: "generation_journey_observed_v1",
					properties: { anonymousSessionHash: hash, journey },
				},
			});
			expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({ diagnostics: journey }));
			mocks.record.mockClear();
			for (const event of [
				{
					name: "generation_journey_confirmed_v1",
					properties: {
						anonymousSessionHash: hash,
						journey: { ...journey, stage: "job_admitted", entityHash: hash },
					},
				},
				{
					name: "generation_journey_observed_v1",
					properties: { anonymousSessionHash: hash, journey: { ...journey, prompt: "private" } },
				},
				{
					name: "generation_journey_observed_v1",
					properties: { anonymousSessionHash: hash, journey: { ...journey, entityHash: hash } },
				},
			])
				await expect(invoke({ ...input, event })).rejects.toThrow();
			expect(mocks.record).not.toHaveBeenCalled();
		},
	);
	it("records only visible-client auth observations on bounded auth paths and rejects prefetch", async () => {
		const body = {
			...input,
			path: "/auth/login?returnTo=private&token=secret",
			event: {
				name: "generation_journey_observed_v1",
				properties: { anonymousSessionHash: hash, journey: { version: 1, stage: "auth_viewed" } },
			},
		};
		await invoke(body);
		expect(mocks.record).toHaveBeenCalledWith(
			expect.objectContaining({
				path: "/auth/login",
				diagnostics: { version: 1, stage: "auth_viewed" },
			}),
		);
		mocks.record.mockClear();
		expect(await invoke(body, { "sec-purpose": "prefetch;prerender" })).toEqual({
			accepted: false,
		});
		expect(await invoke({ ...body, path: "/settings/private" })).toEqual({ accepted: false });
		expect(mocks.record).not.toHaveBeenCalled();
	});
	it.each(["birthday-portrait", "birthday-dog"])(
		"stores the displayed birthday variant %s",
		async (homepageVariant) => {
			await invoke({
				...input,
				path: "/",
				event: {
					name: "homepage_idea_selected",
					properties: {
						anonymousSessionHash: hash,
						homepageIdea: "birthday-card",
						homepagePlacement: "quick-start",
						homepageVariant,
					},
				},
			});
			expect(mocks.record).toHaveBeenCalledWith(
				expect.objectContaining({
					diagnostics: {
						homepageIdea: "birthday-card",
						homepagePlacement: "quick-start",
						homepageVariant,
					},
				}),
			);
		},
	);
	it.each([
		"photo_style_shared",
		"photo_style_opened",
		"photo_style_recovery_selected",
		"next_photo_selected",
	] as const)("records only the public style for %s", async (name) => {
		await invoke({
			...input,
			path: "/create",
			event: { name, properties: { anonymousSessionHash: hash, photoStyle: "watercolor" } },
		});
		expect(mocks.record).toHaveBeenCalledWith(
			expect.objectContaining({ name, diagnostics: { photoStyle: "watercolor" } }),
		);
	});
	it.each([
		"sheru-bhai",
		"christmas",
		"restore-photo",
		"birthday-card",
		"gta-6-wallpaper",
		"kung-fu-cat",
	])("keeps the selected homepage idea %s in stored click diagnostics", async (homepageIdea) => {
		await invoke({
			...input,
			path: "/",
			event: {
				name: "homepage_idea_selected",
				properties: { anonymousSessionHash: hash, homepageIdea, status: "selected" },
			},
		});
		expect(mocks.record).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "homepage_idea_selected",
				path: "/",
				diagnostics: { homepageIdea, homepagePlacement: "quick-start" },
			}),
		);
	});
	it.each(["watercolor", "vintage-photo", "christmas", "green-booth-freestyle"])(
		"stores separate preview and create clicks for showcase idea %s",
		async (homepageIdea) => {
			for (const name of ["homepage_idea_preview_selected", "homepage_idea_selected"]) {
				await invoke({
					...input,
					path: "/",
					event: {
						name,
						properties: {
							anonymousSessionHash: hash,
							homepageIdea,
							homepagePlacement: "showcase",
							status: "selected",
						},
					},
				});
				expect(mocks.record).toHaveBeenLastCalledWith(
					expect.objectContaining({
						name,
						path: "/",
						diagnostics: { homepageIdea, homepagePlacement: "showcase" },
					}),
				);
			}
		},
	);
	it("rejects unknown homepage identifiers before storage", async () => {
		await expect(
			invoke({
				...input,
				event: {
					name: "homepage_idea_selected",
					properties: {
						anonymousSessionHash: hash,
						homepageIdea: "unregistered-effect",
						homepagePlacement: "showcase",
					},
				},
			}),
		).rejects.toThrow();
		expect(mocks.record).not.toHaveBeenCalled();
	});
	it("validates the browser's assigned arm and stores only bounded experiment diagnostics", async () => {
		const variant = growthExperimentVariant("pricing-default-v1", hash);
		const experiment = { experimentId: "pricing-default-v1", variant };
		const body = {
			...input,
			event: { name: "experiment_exposed", properties: { anonymousSessionHash: hash, experiment } },
		};
		await invoke(body);
		expect(mocks.record).toHaveBeenCalledWith(
			expect.objectContaining({ userId: "customer", diagnostics: experiment }),
		);
		mocks.record.mockClear();
		await expect(
			invoke({
				...body,
				event: {
					...body.event,
					properties: {
						...body.event.properties,
						experiment: { ...experiment, variant: variant === "annual" ? "monthly" : "annual" },
					},
				},
			}),
		).rejects.toThrow();
		await expect(
			invoke({
				...body,
				event: {
					...body.event,
					properties: {
						...body.event.properties,
						experiment: { ...experiment, privateJobId: "secret" },
					},
				},
			}),
		).rejects.toThrow();
		await expect(
			invoke({
				...body,
				event: { name: "experiment_clicked", properties: { anonymousSessionHash: hash } },
			}),
		).rejects.toThrow();
		expect(await invoke(body, { cookie: "consent=false" })).toEqual({ accepted: false });
		expect(mocks.record).not.toHaveBeenCalled();
	});
	it("cannot forge the server registration proof", async () => {
		await expect(
			invoke({ ...input, event: { ...input.event, name: "registration_confirmed" } }),
		).rejects.toThrow();
		expect(mocks.record).not.toHaveBeenCalled();
	});
	it("does not count private routes as public visits", async () => {
		const result = await invoke({
			...input,
			event: { name: "page_viewed", properties: input.event.properties },
			path: "/settings/billing",
		});
		expect(result).toEqual({ accepted: false });
		expect(mocks.record).not.toHaveBeenCalled();
	});
	it("accepts the browser transport's ordinary JSON at its actual HTTP path", async () => {
		const headers = new Headers({
			origin: "https://ezimageai.com",
			"content-type": "application/json",
			cookie: `consent=true; consent_version=2; ezpic_analytics_session=${hash}`,
		});
		const result = await new OpenAPIHandler({ analytics: { ingest: ingestGrowthEvent } }).handle(
			new Request("https://ezimageai.com/api/analytics/events", {
				method: "POST",
				headers,
				body: JSON.stringify(input),
			}),
			{ prefix: "/api", context: { headers } },
		);
		expect(result.matched).toBe(true);
		expect(result.response?.status).toBe(200);
		expect(await result.response?.json()).toEqual({ accepted: true });
	});
	it("requires both consent and a matching session cookie", async () => {
		expect(await invoke(input, { cookie: "consent=false" })).toEqual({ accepted: false });
		expect(mocks.session).not.toHaveBeenCalled();
		expect(mocks.record).not.toHaveBeenCalled();
		await expect(
			invoke({
				...input,
				event: { ...input.event, properties: { anonymousSessionHash: `sha256:${"b".repeat(64)}` } },
			}),
		).rejects.toThrow();
	});
	it("rejects cross-origin requests and client-supplied identity", async () => {
		await expect(invoke(input, { origin: "https://evil.test" })).rejects.toThrow();
		await expect(invoke({ ...input, userId: "other" })).rejects.toThrow();
		expect(mocks.record).not.toHaveBeenCalled();
	});
	it("uses authenticated identity, safe campaign source and server device classification", async () => {
		await invoke({
			...input,
			path: "/create?job=private",
			firstTouch: {
				version: 1,
				landingPath: "/create?prompt=secret",
				referrerOrigin: "https://www.google.com/search?q=private",
				source: "campaign",
				utmSource: "chatgpt.com",
				utmMedium: "ai-assistant",
				utmCampaign: null,
				capturedAt: new Date().toISOString(),
			},
		});
		expect(mocks.record).toHaveBeenCalledWith(
			expect.objectContaining({
				userId: "customer",
				internal: false,
				source: "chatgpt.com",
				device: "mobile",
				path: "/create",
			}),
		);
		expect(JSON.stringify(mocks.record.mock.calls)).not.toMatch(/private|prompt|search\?/);
	});
	it("marks administrators and impersonation as internal; bots do not write", async () => {
		mocks.session.mockResolvedValue({
			user: { id: "admin", role: "admin", email: "admin@example.test" },
			session: {},
		});
		await invoke();
		expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({ internal: true }));
		mocks.record.mockClear();
		await invoke(input, { "user-agent": "Googlebot" });
		expect(mocks.record).not.toHaveBeenCalled();
	});
	it("does not accept raw errors, prompts or arbitrary event properties", async () => {
		await expect(
			invoke({
				...input,
				event: {
					...input.event,
					properties: { ...input.event.properties, prompt: "private prompt" },
				},
			}),
		).rejects.toThrow();
		expect(mocks.record).not.toHaveBeenCalled();
	});
});
