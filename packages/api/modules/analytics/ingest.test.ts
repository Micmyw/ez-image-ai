import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { call, type InferRouterInputs } from "@orpc/server";
import { growthExperimentVariant } from "@repo/config/growth-experiments";
import {
	analyticsPageLocation,
	growthAnalyticsPath,
	publicAnalyticsPath,
} from "@repo/utils/lib/analytics-page";
import { sendFirstPartyGrowthEvent } from "@repo/utils/lib/conversion-transport";
import {
	createBrowserGrowthAnalyticsDispatcher,
	createGrowthContentAttributionStore,
} from "@repo/utils/lib/growth-analytics";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ session: vi.fn(), record: vi.fn(), report: vi.fn() }));
vi.mock("@repo/utils/lib/pvuv-server", () => ({ reportPvuvEvent: mocks.report }));
vi.mock("@repo/auth", () => ({ auth: { api: { getSession: mocks.session } } }));
vi.mock("@repo/database/analytics", () => ({ recordGrowthObservations: mocks.record }));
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
function observation({ id, event, ...context }: { id: string; event: unknown; path: string }) {
	return { ...context, observations: [{ id, event }] };
}
function invoke(body: unknown = input, values: Record<string, string> = {}) {
	return ingest(observation(body as typeof input), values);
}
function ingest(body: unknown, values: Record<string, string> = {}) {
	return call(ingestGrowthEvent, body as InferRouterInputs<typeof ingestGrowthEvent>, {
		context: {
			headers: new Headers({
				origin: "https://ezimageai.com",
				cookie: `consent=true; consent_version=2; ezpic_analytics_session=${hash}; better-auth.session_token=fixture`,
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
	mocks.record.mockReset().mockResolvedValue({ accepted: true, inserted: [input.id] });
});
describe("portrait tool PVUV goals", () => {
	const animal = "/what-animal-do-i-look-like-ai";
	const fashion = "/fashion-show-front-row-ai";
	const cat = "/hungry-cat-at-5-am-ai";
	const visitorId = "26a4d774-a7c9-44ad-a6ec-dfecfe13eb8d";
	const guest = {
		cookie: `consent=true; consent_version=2; ezpic_analytics_session=${hash}; _pv_id=${visitorId}`,
	};
	const action = (path: string, name: string, fields = {}) => ({
		...input,
		path,
		event: { name, properties: { anonymousSessionHash: hash, ...fields } },
	});
	const idea = (tool: string, preview = false, placement = "showcase") =>
		action("/", preview ? "homepage_idea_preview_selected" : "homepage_idea_selected", {
			homepageIdea: tool,
			homepagePlacement: placement,
			status: "selected",
		});
	const portrait = (path: string, tool: string, step: string, entry?: string) =>
		action(path, "portrait_tool_observed", { portrait: { tool, step, ...(entry && { entry }) } });
	const catEvent = (step: string, fields = {}, path = cat) =>
		action(path, "portrait_tool_observed", { portrait: { tool: "hungry-cat", step, ...fields } });

	it.each([
		[action("/", "portrait_showcase_viewed"), "portrait_showcase_viewed", undefined],
		[
			portrait("/", "hungry-cat", "clicked", "video_templates"),
			"hungry_cat_clicked",
			{ hungry_cat_entry: "video_templates" },
		],
		[portrait(cat, "hungry-cat", "photo_selected"), "hungry_cat_photo_selected", undefined],
		[portrait(cat, "hungry-cat", "sign_in_clicked"), "hungry_cat_sign_in_clicked", undefined],
		[portrait(cat, "hungry-cat", "upload_clicked"), "hungry_cat_upload_clicked", undefined],
		[
			catEvent("reference_viewed", { reference: "ig_siamese" }),
			"hungry_cat_reference_viewed",
			{ cat_display: "ig_siamese" },
		],
		[
			catEvent("reference_selected", { reference: "tk_black" }),
			"hungry_cat_reference_selected",
			{ cat_select: "tk_black" },
		],
		[
			catEvent("reference_error", { reference: "tk_skit" }),
			"hungry_cat_reference_error",
			{ cat_error: "tk_skit" },
		],
		[
			catEvent("reference_opened", { reference: "tk_original" }),
			"hungry_cat_reference_opened",
			{ cat_open: "tk_original" },
		],
		[
			catEvent("tiktok_played", { reference: "tk_black" }),
			"hungry_cat_tiktok_played",
			{ cat_play: "tk_black" },
		],
		[
			catEvent("quality_selected", { quality: "2k" }),
			"hungry_cat_quality_selected",
			{ cat_quality: "2k" },
		],
		[catEvent("script_opened"), "hungry_cat_script_opened", undefined],
		[catEvent("storyboard_selected"), "hungry_cat_storyboard_selected", undefined],
		[catEvent("captions_clicked"), "hungry_cat_captions_clicked", undefined],
		[catEvent("clock_clicked"), "hungry_cat_clock_clicked", undefined],
		[idea("animal-twin", true), "animal_twin_preview_selected", undefined],
		[idea("front-row", true), "front_row_preview_selected", undefined],
		[idea("animal-twin"), "animal_twin_clicked", { animal_twin_entry: "homepage_popup" }],
		[
			idea("animal-twin", false, "quick-start"),
			"animal_twin_clicked",
			{ animal_twin_entry: "quick_start" },
		],
		[idea("front-row"), "front_row_clicked", { front_row_entry: "homepage_popup" }],
		[
			portrait("/", "animal-twin", "clicked", "image_tools"),
			"animal_twin_clicked",
			{ animal_twin_entry: "image_tools" },
		],
		[
			portrait("/", "front-row", "clicked", "video_templates"),
			"front_row_clicked",
			{ front_row_entry: "video_templates" },
		],
		[
			portrait(fashion, "animal-twin", "clicked", "related_tool"),
			"animal_twin_clicked",
			{ animal_twin_entry: "related_tool" },
		],
		[
			portrait("/create", "front-row", "clicked", "mobile_menu"),
			"front_row_clicked",
			{ front_row_entry: "mobile_menu" },
		],
		[portrait(animal, "animal-twin", "upload_clicked"), "animal_twin_upload_clicked", undefined],
		[portrait(animal, "animal-twin", "sign_in_clicked"), "animal_twin_sign_in_clicked", undefined],
		[portrait(fashion, "front-row", "upload_clicked"), "front_row_upload_clicked", undefined],
		[
			portrait(animal + "?look=cat&job=private", "animal-twin", "photo_selected"),
			"animal_twin_photo_selected",
			undefined,
		],
		[
			portrait(animal, "animal-twin", "generate_clicked"),
			"animal_twin_generate_clicked",
			undefined,
		],
		[portrait(fashion, "front-row", "sign_in_clicked"), "front_row_sign_in_clicked", undefined],
		[portrait(fashion, "front-row", "photo_selected"), "front_row_photo_selected", undefined],
	] as const)("sends only the new consented goal for %j", async (body, name, props) => {
		expect(await invoke(body, guest)).toEqual({ accepted: true });
		expect(mocks.record).toHaveBeenCalledOnce();
		expect(mocks.report).toHaveBeenCalledOnce();
		expect(mocks.report.mock.calls[0]![0]).toStrictEqual({
			name,
			visitorId,
			userId: undefined,
			key: input.id,
			timestamp: expect.any(Number),
			...(props && { props }),
		});
		expect(JSON.stringify(mocks.record.mock.calls)).not.toContain("private");
		mocks.record.mockResolvedValueOnce({ accepted: true, inserted: [] });
		await invoke(body, guest);
		expect(mocks.report).toHaveBeenCalledOnce();
	});

	it.each(["768p", "2k"])("counts only explicit Hungry Cat actions in %s", async (resolution) => {
		const click = (phase: string, path = cat, duration = 15, name = "generation_action_observed") =>
			action(path, name, {
				generation: {
					mediaKind: "video",
					phase,
					publicModel: "video-minimax-h3",
					inputCount: 1,
					resolution,
					duration,
					aspectRatio: "9:16",
					sound: true,
				},
			});
		await invoke(click("quote", "/create"), guest);
		await invoke(click("quote", cat, 10), guest);
		await invoke(click("quote", cat, 15, "generation_input_observed"), guest);
		expect(mocks.report).not.toHaveBeenCalled();
		await invoke(click("quote"), guest);
		await invoke(click("confirm"), guest);
		expect(mocks.report.mock.calls.map(([goal]) => goal.name)).toEqual([
			"hungry_cat_generate_clicked",
			"hungry_cat_confirm_clicked",
		]);
	});
	it("routes only front row video action clicks and never automatic quote observations", async () => {
		const video = (phase: string, path = fashion, name = "generation_action_observed", count = 1) =>
			action(path, name, {
				generation: {
					mediaKind: "video",
					phase,
					publicModel: "video-happywan",
					duration: 8,
					inputCount: count,
					aspectRatio: "9:16",
					sound: true,
				},
			});
		await invoke(video("quote", "/create"));
		await invoke(video("quote", fashion, "generation_input_observed"));
		await invoke(video("quote", fashion, undefined, 0));
		await invoke(video("submitted"));
		expect(mocks.report).not.toHaveBeenCalled();
		await invoke(video("quote"));
		await invoke(video("confirm"));
		expect(mocks.report.mock.calls.map(([p]) => p.name)).toEqual([
			"front_row_generate_clicked",
			"front_row_confirm_clicked",
		]);
		expect(mocks.report.mock.calls[0]![0]).toMatchObject({ userId: "customer" });
		expect(JSON.stringify(mocks.report.mock.calls)).not.toMatch(/sound|happywan|9:16/);
	});

	it("rejects forged locations, unregistered values, mixed content and private fields", async () => {
		for (const body of [
			portrait(animal, "front-row", "upload_clicked"),
			catEvent("reference_viewed", { reference: "ig_ginger" }, fashion),
			portrait("/admin", "animal-twin", "generate_clicked"),
			portrait("/admin", "animal-twin", "clicked", "sidebar"),
			portrait("/auth/login", "front-row", "clicked", "footer"),
			portrait("https://example.org/", "animal-twin", "clicked", "desktop_menu"),
			portrait(fashion, "front-row", "generate_clicked"),
			portrait(animal, "animal-twin", "clicked", "related_tool"),
			portrait("/", "front-row", "clicked", "image_tools"),
			portrait("/create", "front-row", "clicked", "video_templates"),
			action(fashion, "portrait_showcase_viewed"),
			{ ...idea("animal-twin"), path: "/create" },
			idea("front-row", false, "quick-start"),
			idea("animal-twin", true, "quick-start"),
		])
			expect(await invoke(body)).toEqual({ accepted: false });
		for (const body of [
			portrait("/", "unknown", "upload_clicked"),
			catEvent("reference_selected", { reference: "https://example.invalid/post" }),
			catEvent("reference_viewed", { reference: "ig_calico", creator: "private" }),
			catEvent("tiktok_played", { reference: "ig_calico" }),
			catEvent("quality_selected", { quality: "4k" }),
			action(animal, "portrait_tool_observed", {
				portrait: { tool: "animal-twin", step: "reference_error", reference: "tk_skit" },
			}),
			portrait("/", "animal-twin", "clicked", "rogue"),
			portrait(fashion, "front-row", "photo_selected", "mobile_menu"),
			action(animal, "portrait_tool_observed", {
				portrait: { tool: "animal-twin", step: "upload_clicked", fileName: "x" },
			}),
			action(animal, "portrait_tool_observed", {
				portrait: { tool: "animal-twin", step: "upload_clicked" },
				task_hash: hash,
			}),
			action("/", "portrait_showcase_viewed", { status: "viewed" }),
			action(animal, "purchase_clicked", {
				portrait: { tool: "animal-twin", step: "upload_clicked" },
			}),
		])
			await expect(invoke(body)).rejects.toThrow();
		expect(mocks.record).not.toHaveBeenCalled();
		expect(mocks.report).not.toHaveBeenCalled();
	});

	it("never exports without permission, identity or external traffic", async () => {
		const body = idea("front-row");
		await invoke(body, { cookie: guest.cookie.replace("consent=true", "consent=false") });
		await invoke(body, { ...guest, "sec-gpc": "1" });
		await invoke(body, { ...guest, purpose: "prefetch" });
		await invoke(body, { ...guest, "user-agent": "Googlebot" });
		expect(mocks.record).not.toHaveBeenCalled();
		await invoke(body, { cookie: guest.cookie.replace(visitorId, "invalid") });
		mocks.session.mockResolvedValueOnce({ user: { id: "admin", role: "admin" }, session: {} });
		await invoke(body);
		mocks.session.mockResolvedValueOnce({
			user: { id: "u" },
			session: { impersonatedBy: "staff" },
		});
		await invoke(body);
		expect(mocks.report).not.toHaveBeenCalled();
	});

	it("captures just the tool path and no stale article in a dedicated keepalive request", async () => {
		const url = new URL(
			"https://ezimageai.com" + animal + "?look=fox&prompt=private&job=private#private",
		);
		expect(publicAnalyticsPath(url)).toBeNull();
		expect(growthAnalyticsPath(url)).toBe(animal);
		const fetch = vi.fn(async (_path: string, _opts: RequestInit) =>
			Response.json({ accepted: true }),
		);
		vi.stubGlobal("fetch", fetch);
		vi.stubGlobal("document", { cookie: guest.cookie, referrer: "" });
		vi.stubGlobal("window", { location: url });
		try {
			const store = createGrowthContentAttributionStore({ hasConsent: () => true });
			expect(
				store.set({
					source_blog_id: "old-post",
					entry_path: "/blog/old-post",
					internal_source: "blog",
				}),
			).toBe(true);
			const browser = createBrowserGrowthAnalyticsDispatcher({
				getCookie: () => guest.cookie,
				dispatch: vi.fn(),
				resolveAnonymousSessionHash: async () => hash,
				attribution: store,
				sendExternal: sendFirstPartyGrowthEvent,
			});
			expect(await browser.track(portrait(animal, "animal-twin", "generate_clicked").event)).toBe(
				"sent",
			);
			const request = fetch.mock.calls[0]![1];
			expect(request).toMatchObject({ referrer: "", keepalive: true });
			if (typeof request.body !== "string") throw new Error("Missing event body");
			expect(request.body).not.toMatch(/private|old-post|look=fox/);
			expect(JSON.parse(request.body)).toMatchObject({
				path: animal,
				observations: [{ event: { name: "portrait_tool_observed" } }],
			});
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe("consented first-party ingestion", () => {
	it("keeps invitation codes and private URL fields out of pricing analytics", async () => {
		const code = "b".repeat(32);
		const invite = new URL(`https://ezimageai.com/api/rewards/invite?code=${code}`);
		const page = new URL(
			`https://ezimageai.com/create?code=${code}&job=private&prompt=private&utm_source=${code}#private`,
		);
		expect(growthAnalyticsPath(invite)).toBeNull();
		expect(analyticsPageLocation(invite)).toBe("https://ezimageai.com/");
		expect(analyticsPageLocation(page)).toBe("https://ezimageai.com/create");
		const fetch = vi.fn(async (_path: string, _options: RequestInit) =>
			Response.json({ accepted: true }),
		);
		vi.stubGlobal("fetch", fetch);
		vi.stubGlobal("window", { location: page });
		vi.stubGlobal("document", {
			cookie: `consent=true; consent_version=2; ezpic_analytics_session=${hash}`,
			referrer: invite.href,
		});
		try {
			await sendFirstPartyGrowthEvent({
				name: "pricing_credits_clicked",
				properties: { anonymousSessionHash: hash },
			});
			const request = fetch.mock.calls[0]![1];
			expect(request.referrer).toBe("");
			expect(request.body).not.toContain(code);
			expect(request.body).not.toContain("private");
			expect(request.body).not.toContain("invite");
			expect(request.body).toContain('"path":"/create"');
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it("records pricing choices separately from checkout without forwarding them to PVUV", async () => {
		const submitted = (name: string, fields: Record<string, string> = {}) =>
			invoke({ ...input, event: { name, properties: { anonymousSessionHash: hash, ...fields } } });
		for (const [name, fields] of [
			["pricing_plan_selected", {}],
			["pricing_plan_selected", { plan: "free" }],
			["pricing_section_viewed", { plan: "creator" }],
			["pricing_credits_clicked", { productKind: "CREDIT_PACK" }],
		] as const)
			await expect(submitted(name, fields)).rejects.toThrow();
		expect(mocks.record).not.toHaveBeenCalled();
		await expect(submitted("pricing_plan_selected", { plan: "creator" })).resolves.toEqual({
			accepted: true,
		});
		expect(mocks.record).toHaveBeenCalledWith(
			expect.objectContaining({
				observations: [
					{
						id: input.id,
						name: "pricing_plan_selected",
						productKind: null,
						errorCategory: null,
						diagnostics: { plan: "creator" },
					},
				],
			}),
		);
		expect(mocks.report).not.toHaveBeenCalled();
	});
	it.each(["content_rejected", "review_required", "safety_unavailable"])(
		"keeps the %s diagnostic off the replay event bus",
		async (reason) => {
			const dispatch = vi.fn();
			const sendExternal = vi.fn();
			const tracker = createBrowserGrowthAnalyticsDispatcher({
				getCookie: () => "consent=true; consent_version=2",
				dispatch,
				sendExternal,
			});
			const event = {
				name: "generation_input_observed",
				properties: { generation: { mediaKind: "image", phase: "blocked", reason } },
			};
			await expect(tracker.track(event)).resolves.toBe("sent");
			expect(sendExternal).toHaveBeenCalledExactlyOnceWith(event);
			expect(dispatch).not.toHaveBeenCalled();
		},
	);
	it("keeps the reference editor path without private image or prompt state", () => {
		const path = "/reference-image-editor";
		const url = new URL(
			`https://ezimageai.com${path}?job=private&prompt=private&utm_source=google#asset=private`,
		);
		expect(publicAnalyticsPath(url)).toBe(path);
		expect(growthAnalyticsPath(url)).toBe(path);
		expect(growthAnalyticsPath(url, "editor_offer")).toBe(path);
		expect(growthAnalyticsPath(url, "plan_picker")).toBe(path);
		expect(analyticsPageLocation(url)).toBe(`${url.origin}${path}?utm_source=google`);
		expect(publicAnalyticsPath(new URL(`${path}/private`, url))).toBeNull();
	});

	it("checks a whole image group before resolving identity and saving once", async () => {
		const upload = {
			id: crypto.randomUUID(),
			event: { name: "source_upload_completed", properties: { anonymousSessionHash: hash } },
		};
		const visible = {
			id: input.id,
			event: {
				name: "generation_journey_observed_v1",
				properties: {
					anonymousSessionHash: hash,
					task_hash: hash,
					journey: { version: 1, stage: "result_visible" },
				},
			},
		};
		const path = "/create?job=private";
		const group = { path, observations: [upload, visible] };
		for (const observations of [
			[],
			[upload, upload],
			[visible, { ...visible, id: crypto.randomUUID() }],
			[upload, { id: input.id, event: input.event }],
			[
				upload,
				{
					...visible,
					event: {
						...visible.event,
						properties: {
							...visible.event.properties,
							anonymousSessionHash: "sha256:" + "b".repeat(64),
						},
					},
				},
			],
			[
				upload,
				{
					...visible,
					event: {
						...visible.event,
						properties: { ...visible.event.properties, prompt: "private" },
					},
				},
			],
			Array.from({ length: 13 }, () => ({ ...upload, id: crypto.randomUUID() })),
		])
			await expect(ingest({ path, observations })).rejects.toThrow();
		await expect(ingest(input)).rejects.toThrow();
		expect(await ingest(group, { "sec-gpc": "1" })).toEqual({ accepted: false });
		expect(mocks.session).not.toHaveBeenCalled();
		expect(mocks.record).not.toHaveBeenCalled();
		expect(await ingest(group)).toEqual({ accepted: true });
		expect(mocks.session).toHaveBeenCalledOnce();
		expect(mocks.record).toHaveBeenCalledOnce();
		expect(mocks.record).toHaveBeenCalledWith(
			expect.objectContaining({
				path: "/create",
				userId: "customer",
				observations: [
					expect.objectContaining({ id: upload.id, name: upload.event.name }),
					expect.objectContaining({ id: visible.id, name: visible.event.name }),
				],
			}),
		);
		expect(mocks.report).toHaveBeenCalledOnce();
		expect(await ingest({ path, observations: [visible, upload] })).toEqual({ accepted: true });
		expect(mocks.report).toHaveBeenCalledTimes(2);
		mocks.report.mockClear();
		mocks.record.mockResolvedValueOnce({ accepted: true, inserted: [upload.id] });
		expect(await ingest(group)).toEqual({ accepted: true });
		expect(mocks.report).not.toHaveBeenCalled();
	});
	it("keeps a consented pre-job NSFW observation private and bound to a generation action", async () => {
		const observation = {
			version: 1,
			stage: "generation_failed_observed",
			actionRef: "6d4d1ea9-00c7-41e9-891b-be44e97016e1",
			publicModel: "image-gpt-image-2",
			reason: "nsfw_rejected",
		};
		const body = (journey: unknown) => ({
			...input,
			path: "/",
			event: {
				name: "generation_journey_observed_v1",
				properties: { anonymousSessionHash: hash, journey },
			},
		});
		mocks.session.mockResolvedValue(null);
		await invoke(body(observation), { cookie: "consent=false" });
		expect(mocks.record).not.toHaveBeenCalled();
		await invoke(body(observation));
		expect(mocks.record).toHaveBeenCalledWith(
			expect.objectContaining({
				observations: [expect.objectContaining({ diagnostics: observation })],
				userId: null,
				sessionHash: hash,
			}),
		);
		for (const invalid of [
			{ ...observation, stage: "generate_clicked" },
			{ ...observation, actionRef: undefined },
			{ ...observation, publicModel: undefined },
			{ ...observation, prompt: "private" },
			{ ...observation, jobHash: hash },
		])
			await expect(invoke(body(invalid))).rejects.toThrow();
		expect(mocks.record).toHaveBeenCalledTimes(1);
		expect(mocks.report).not.toHaveBeenCalled();
	});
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
		await invoke(body, { cookie: `${headers.cookie}; __Secure-better-auth.session_token=fixture` });
		expect(mocks.report).not.toHaveBeenCalled();
	});
	it.each([
		[
			"photo_example_selected",
			"/reference-image-editor?job=private",
			{ photoExample: "portrait_lighting" },
			{ example: "portrait_lighting", entry: "reference_image_editor" },
		],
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

	describe("manual reference suggestions", () => {
		const visitorId = "26a4d774-a7c9-44ad-a6ec-dfecfe13eb8d";
		const headers = {
			cookie: `consent=true; consent_version=2; ezpic_analytics_session=${hash}; _pv_id=${visitorId}; better-auth.session_token=fixture`,
		};
		const body = (properties: Record<string, unknown>) => ({
			id: input.id,
			path: "/reference-image-editor",
			event: {
				name: "reference_look_applied",
				properties: { anonymousSessionHash: hash, ...properties },
			},
		});
		it("omits previous article attribution, first touch and the private URL in transit", async () => {
			const attribution = createGrowthContentAttributionStore({ hasConsent: () => true });
			expect(
				attribution.set({
					entry_path: "/blog/portrait",
					internal_source: "blog",
					source_blog_id: "portrait",
				}),
			).toBe(true);
			const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
				Response.json({ accepted: true }),
			);
			vi.stubGlobal("fetch", fetch);
			vi.stubGlobal("document", { cookie: headers.cookie });
			vi.stubGlobal("window", {
				location: new URL("https://ezimageai.com/reference-image-editor?job=private"),
			});
			try {
				const dispatcher = createBrowserGrowthAnalyticsDispatcher({
					attribution,
					getCookie: () => headers.cookie,
					resolveAnonymousSessionHash: async () => hash,
					dispatch: vi.fn(),
					sendExternal: sendFirstPartyGrowthEvent,
				});
				const event = { name: "reference_look_applied", properties: { referenceMode: "style" } };
				expect(await dispatcher.track(event)).toBe("sent");
				expect(fetch).toHaveBeenCalledOnce();
				const request = fetch.mock.calls[0]![1];
				expect(request.referrer).toBe("");
				if (typeof request.body !== "string") throw new Error("Expected JSON analytics body");
				expect(JSON.parse(request.body)).toEqual({
					path: "/reference-image-editor",
					observations: [{ id: expect.any(String), event: body(event.properties).event }],
				});
			} finally {
				vi.unstubAllGlobals();
			}
		});
		it.each(["background", "style", "lighting"])(
			"reports only %s and no account ID",
			async (referenceMode) => {
				await invoke(body({ referenceMode }), headers);
				expect(mocks.record).toHaveBeenCalledWith(
					expect.objectContaining({
						userId: null,
						path: "/reference-image-editor",
						source: null,
						observations: [expect.objectContaining({ diagnostics: { referenceMode } })],
					}),
				);
				expect(mocks.report).toHaveBeenCalledWith({
					name: "reference_look_applied",
					props: { reference_mode: referenceMode },
					visitorId,
					key: input.id,
					timestamp: expect.any(Number),
				});
			},
		);
		it("rejects missing, mixed or arbitrary properties before recording", async () => {
			for (const extra of [
				{ referenceMode: "sample" },
				{ referenceMode: undefined },
				{ task_hash: hash },
				{ photoExample: "watercolor" },
				{ status: "viewed" },
				{ fileName: "private.jpg" },
				{ colors: ["#000000"] },
				{ prompt: "private" },
				{ url: "https://private.test" },
				{ email: "private@example.test" },
			])
				await expect(invoke(body({ referenceMode: "style", ...extra }))).rejects.toThrow();
			const mixed = body({ referenceMode: "style" });
			mixed.event.name = "page_viewed";
			await expect(invoke(mixed)).rejects.toThrow();
			expect(mocks.record).not.toHaveBeenCalled();
			expect(mocks.report).not.toHaveBeenCalled();
		});
		it("requires the reference page and consent and excludes unlinked, internal and duplicate reports", async () => {
			const valid = body({ referenceMode: "style" });
			expect(await invoke({ ...valid, path: "/image-to-image" }, headers)).toEqual({
				accepted: false,
			});
			await invoke(valid, {
				cookie: `consent=false; consent_version=2; ezpic_analytics_session=${hash}`,
			});
			await invoke(valid, { ...headers, "sec-gpc": "1" });
			expect(mocks.record).not.toHaveBeenCalled();
			await invoke(valid);
			expect(mocks.record).toHaveBeenCalledOnce();
			mocks.record.mockResolvedValueOnce({ accepted: true, inserted: [] });
			await invoke(valid, headers);
			mocks.session.mockResolvedValueOnce({ user: { id: "admin", role: "admin" }, session: {} });
			await invoke(valid, headers);
			expect(mocks.report).not.toHaveBeenCalled();
		});
	});

	it.each([
		["homepage_popup", "/?lang=fr", "/"],
		["homepage_pricing", "/", "/"],
		["create_pricing", "/create?mode=video", "/create"],
		["pricing_page", "/pricing?plan=starter&interval=month", "/pricing"],
		["plan_picker", "/create?job=private", "/create"],
		["editor_offer", "/create?job=private", "/create"],
		["editor_offer", "/blog/portrait?prompt=private", "/blog/portrait"],
		["editor_offer", "/models/gpt-image-2?job=private", "/models/gpt-image-2"],
		["editor_offer", "/gpt-image-2-6-flare?job=private", "/gpt-image-2-6-flare"],
	])(
		"keeps Starter clicks and views separate from %s on %s",
		async (starterEntry, path, safePath) => {
			const visitorId = "26a4d774-a7c9-44ad-a6ec-dfecfe13eb8d";
			const headers = {
				cookie: `consent=true; consent_version=2; ezpic_analytics_session=${hash}; _pv_id=${visitorId}`,
			};
			for (const [name, property] of [
				["starter_plan_clicked", "starter_entry"],
				["starter_plan_viewed", "starter_view_entry"],
			] as const) {
				const body = {
					id: crypto.randomUUID(),
					path,
					event: { name, properties: { anonymousSessionHash: hash, starterEntry } },
				};
				mocks.report.mockClear();
				mocks.record.mockResolvedValueOnce({ accepted: true, inserted: [body.id] });
				expect(await invoke(body, headers)).toEqual({ accepted: true });
				expect(mocks.record).toHaveBeenCalledWith(
					expect.objectContaining({
						path: safePath,
						observations: [expect.objectContaining({ name, diagnostics: { starterEntry } })],
					}),
				);
				mocks.record.mockResolvedValueOnce({ accepted: true, inserted: [] });
				await invoke(body, headers);
				expect(mocks.report).toHaveBeenCalledOnce();
				expect(mocks.report).toHaveBeenCalledWith({
					name,
					visitorId,
					userId: undefined,
					key: body.id,
					timestamp: expect.any(Number),
					props: { [property]: starterEntry },
				});
			}
		},
	);

	it.each([
		"starter_sign_in_requested",
		"starter_checkout_requested",
		"starter_checkout_redirected",
		"starter_checkout_failed",
	])(
		"accepts only plan-picker observations for %s and sends no click or view properties",
		async (name) => {
			const body = (properties: Record<string, unknown>) => ({
				...input,
				path: "/pricing?plan=starter&returnTo=private",
				event: { name, properties: { anonymousSessionHash: hash, ...properties } },
			});
			const valid = body({ starterEntry: "plan_picker" });
			for (const extra of [
				{},
				{ starterEntry: "homepage_popup" },
				{ starterEntry: "editor_offer" },
				{ starterEntry: "plan_picker", productKind: "PLAN" },
				{ starterEntry: "plan_picker", plan: "starter" },
				{ starterEntry: "plan_picker", errorCategory: "network" },
				{ starterEntry: "plan_picker", providerUrl: "private" },
			])
				await expect(invoke(body(extra))).rejects.toThrow();
			for (const path of [
				"/auth/login",
				"/admin",
				"/history/private",
				"/portrait-packs",
				"/nano-banana-3/private",
			])
				expect(await invoke({ ...valid, path })).toEqual({ accepted: false });
			await invoke(valid, { "sec-gpc": "1" });
			expect(mocks.record).not.toHaveBeenCalled();
			mocks.session.mockResolvedValueOnce({ user: { id: "staff", role: "admin" }, session: {} });
			await invoke(valid);
			mocks.session.mockResolvedValueOnce({
				user: { id: "customer" },
				session: { impersonatedBy: "staff" },
			});
			await invoke(valid);
			mocks.record.mockResolvedValueOnce({ accepted: true, inserted: [] });
			await invoke(valid);
			expect(mocks.report).not.toHaveBeenCalled();
			await invoke(valid);
			expect(mocks.record).toHaveBeenLastCalledWith(
				expect.objectContaining({
					path: "/pricing",
					observations: [
						expect.objectContaining({ name, diagnostics: { starterEntry: "plan_picker" } }),
					],
				}),
			);
			expect(mocks.report).toHaveBeenCalledOnce();
			expect(mocks.report).toHaveBeenCalledWith({
				name,
				userId: "customer",
				visitorId: undefined,
				key: input.id,
				timestamp: expect.any(Number),
			});
			expect(await invoke({ ...valid, path: "/nano-banana-3?job=private" })).toEqual({
				accepted: true,
			});
		},
	);

	it.each([
		"/ai-gif-generator",
		"/ai-svg-generator",
		"/christmas-wallpaper",
		"/gpt-image-2-6-flare",
		"/gpt-image-2-6-sunburst",
		"/minimax-h3-image",
		"/nano-banana-3",
		"/seedream-5-5",
	])("keeps %s scoped to editor offers and inline checkout and drops query values", (path) => {
		const url = new URL(`https://ezimageai.com${path}?job=private`);
		expect(growthAnalyticsPath(url, "editor_offer")).toBe(path);
		expect(growthAnalyticsPath(url, "plan_picker")).toBe(path);
		expect(growthAnalyticsPath(url)).toBeNull();
		expect(publicAnalyticsPath(url)).toBeNull();
	});

	it("rejects invalid Starter entries and skips private, unconsented and internal clicks", async () => {
		const click = (starterEntry?: string, path = "/pricing", name = "starter_plan_clicked") => ({
			...input,
			path,
			event: { name, properties: { anonymousSessionHash: hash, starterEntry } },
		});
		for (const invalid of [
			click(),
			click("other"),
			click(undefined, "/", "starter_plan_viewed"),
			click("unreviewed", "/", "starter_plan_viewed"),
			click("pricing_page", "/pricing", "purchase_clicked"),
		])
			await expect(invoke(invalid)).rejects.toThrow();
		for (const invalid of [
			click("homepage_popup"),
			click("homepage_pricing"),
			click("create_pricing"),
			click("pricing_page", "/"),
			click("plan_picker", "/auth/login"),
			click("plan_picker", "/admin"),
			click("editor_offer", "/pricing"),
			click("editor_offer", "/photo-to-figurine"),
			click("editor_offer", "/gta-6-wallpaper"),
			click("editor_offer", "/gta-loading-screen-generator"),
			click("editor_offer", "/auth/login"),
			click("editor_offer", "/nano-banana-3/private"),
			click("editor_offer", "https://other.invalid/create"),
			click("editor_offer", "/history/job", "starter_plan_viewed"),
			click("homepage_popup", "/create", "starter_plan_viewed"),
		])
			expect(await invoke(invalid)).toEqual({ accepted: false });
		const body = click("pricing_page");
		await invoke(body, {
			cookie: `consent=false; consent_version=2; ezpic_analytics_session=${hash}`,
		});
		await invoke(body, { "user-agent": "crawler" });
		expect(mocks.record).not.toHaveBeenCalled();
		mocks.session.mockResolvedValueOnce({ user: { id: "admin", role: "admin" }, session: {} });
		await invoke(body);
		expect(mocks.report).not.toHaveBeenCalled();
		await invoke(body);
		expect(mocks.report).toHaveBeenCalledWith(
			expect.objectContaining({ userId: "customer", name: "starter_plan_clicked" }),
		);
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

	it.each(["homepage-headline-v1", "homepage-headline-v2"] as const)(
		"only accepts %s exposures on the homepage",
		async (experimentId) => {
			const experiment = { experimentId, variant: growthExperimentVariant(experimentId, hash) };
			const event = {
				name: "experiment_exposed",
				properties: { anonymousSessionHash: hash, experiment },
			};
			expect(await invoke({ ...input, event, path: "/create" })).toEqual({ accepted: false });
			expect(mocks.record).not.toHaveBeenCalled();
			expect(await invoke({ ...input, event, path: "/" })).toEqual({ accepted: true });
			expect(mocks.record).toHaveBeenCalledWith(
				expect.objectContaining({
					observations: [expect.objectContaining({ diagnostics: experiment })],
				}),
			);
		},
	);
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
			expect.objectContaining({
				observations: [expect.objectContaining({ diagnostics: experiment })],
			}),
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
				path: "/portrait-packs",
				observations: [
					expect.objectContaining({ name: "portrait_pack_observed", diagnostics: portraitPack }),
				],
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
			expect.objectContaining({
				observations: [
					expect.objectContaining({ diagnostics: { task_hash: hash, latencyBucket: "15-59s" } }),
				],
			}),
		);
	});
	it.each(["generate_clicked", "guest_draft_submit_started", "guest_generation_rpc_started"])(
		"keeps %s as a browser observation, not a server confirmation",
		async (stage) => {
			const journey = {
				version: 1,
				stage,
				actionRef: "6d4d1ea9-00c7-41e9-891b-be44e97016e1",
				...(stage === "guest_generation_rpc_started" ? { publicModel: "image-gpt-image-2" } : {}),
			};
			await invoke({
				...input,
				event: {
					name: "generation_journey_observed_v1",
					properties: { anonymousSessionHash: hash, journey },
				},
			});
			expect(mocks.record).toHaveBeenCalledWith(
				expect.objectContaining({
					observations: [expect.objectContaining({ diagnostics: journey })],
				}),
			);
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
				observations: [
					expect.objectContaining({ diagnostics: { version: 1, stage: "auth_viewed" } }),
				],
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
					observations: [
						expect.objectContaining({
							diagnostics: {
								homepageIdea: "birthday-card",
								homepagePlacement: "quick-start",
								homepageVariant,
							},
						}),
					],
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
			expect.objectContaining({
				observations: [
					expect.objectContaining({ name, diagnostics: { photoStyle: "watercolor" } }),
				],
			}),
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
				path: "/",
				observations: [
					expect.objectContaining({
						name: "homepage_idea_selected",
						diagnostics: { homepageIdea, homepagePlacement: "quick-start" },
					}),
				],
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
						path: "/",
						observations: [
							expect.objectContaining({
								name,
								diagnostics: { homepageIdea, homepagePlacement: "showcase" },
							}),
						],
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
			expect.objectContaining({
				userId: "customer",
				observations: [expect.objectContaining({ diagnostics: experiment })],
			}),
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
				body: JSON.stringify(observation(input)),
			}),
			{ prefix: "/api", context: { headers } },
		);
		expect(result.matched).toBe(true);
		expect(result.response?.status).toBe(200);
		expect(await result.response?.json()).toEqual({ accepted: true });
		expect(mocks.session).not.toHaveBeenCalled();
		expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({ userId: null }));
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
