import { mediaJobEventsRoute } from "@repo/api/modules/media/job-events-handler";
import { editorRequestKind, VIDEO_NAVIGATION_RPC_PATH } from "@repo/api/orpc/editor-routes";
import { hydrateVideoRuntimeEnvironment } from "@repo/config/video-runtime-environment";
import { createWorkerDatabaseScope } from "@repo/database/client";
import {
	runWithJobDispatchBinding,
	type JobDispatchBinding,
} from "@repo/jobs/orchestration/dispatch-binding";
import { runWithMediaJobEvents, type MediaJobEventsNamespace } from "@repo/jobs/realtime/context";
import type { VideoWorkflowBinding } from "@repo/jobs/video-v1/contracts";
import { runWithVideoWorkflowBinding } from "@repo/jobs/video-v1/workflow-binding";
import {
	createCloudflareImagesProcessor,
	type CloudflareImagesBinding,
} from "@repo/storage/image-processing/cloudflare-images";
import { runWithImageProcessor } from "@repo/storage/image-processing/context";
import { runWithCloudflareRemoteMedia } from "@repo/storage/lib/cloudflare-remote-media";
import { runWithCloudflareFreeEligibility } from "@repo/utils/free-eligibility";
import { runWithRequestDefer } from "@repo/utils/request-lifecycle";

import { forwardToWebsite } from "../web-host/src/forward";
// @ts-ignore OpenNext generates this module after Next's application type check.
import generatedWorker from "./.open-next/worker.js";
import {
	serveAnalyticsPolicy,
	type AnalyticsPolicyEnvironment,
} from "./cloudflare/analytics-policy";
import { installServerApi } from "./cloudflare/api-bridge";
import { databasePoolSizeForRequest } from "./cloudflare/database-pool";
import { createImageCallbackIngress } from "./cloudflare/image-callback";
import { setPublicDataSecurityHeaders } from "./cloudflare/public-data-headers";
import { publicHealthResponse, serveAnonymousDocument } from "./cloudflare/public-edge";
import { servePublicMetadata, type PublicMetadataAssets } from "./cloudflare/public-metadata";
import { servePublicVideoSample } from "./cloudflare/public-video-samples";
import { runScopedWorkerRequest, type WorkerExecutionContext } from "./cloudflare/request-scope";
import { isImageEditorPath } from "./modules/media/lib/image-editor-routes";

interface WebsiteWorkerEnvironment extends AnalyticsPolicyEnvironment {
	ASSETS?: PublicMetadataAssets;
	WEBSITE_VERSION?: { id?: string };
	VIDEO_RUNTIME_CONFIG?: string;
	VIDEO_V1_ENABLED?: string;
	CANONICAL_ORIGIN: string;
	PAYMENT_WEBHOOK_INGRESS_ORIGIN?: string;
	HYPERDRIVE: { connectionString: string };
	IMAGES: CloudflareImagesBinding;
	VIDEO_WORKFLOW?: VideoWorkflowBinding;
	MEDIA_JOB_EVENTS?: MediaJobEventsNamespace;
	JOBS_DISPATCH?: JobDispatchBinding;
	VIDEO_MEDIA_BUCKET?: unknown;
	VIDEO_V1_UPLOAD_CORS_READY?: string;
}

const openNextWorker = generatedWorker as {
	fetch(
		request: Request,
		environment: WebsiteWorkerEnvironment,
		executionContext: WorkerExecutionContext,
	): Promise<Response>;
};

async function fetchApi(request: Request) {
	const { app } = await import("@repo/api/app");
	return app.fetch(request);
}
installServerApi({ fetch: fetchApi, loadAuth: () => import("@repo/auth") });

// Pass through each handler once, including after an uncertain upload or submission.
async function serveEditor(request: Request) {
	const response = await (await import("@repo/api/editor")).editor.fetch(request);
	const headers = new Headers(response.headers);
	setPublicDataSecurityHeaders(headers, request.url.startsWith("https:"));
	headers.set("Cache-Control", "private, no-store");
	headers.set("CDN-Cache-Control", "no-store");
	headers.set("X-Robots-Tag", "noindex, nofollow");
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

export default {
	fetch(
		request: Request,
		environment: WebsiteWorkerEnvironment,
		executionContext: WorkerExecutionContext,
	): Promise<Response> {
		const callbackIngress = createImageCallbackIngress(request);
		const forward = () =>
			forwardToWebsite(
				request,
				environment.CANONICAL_ORIGIN,
				async (forwardedRequest, url) => {
					const path = url.pathname;
					const health = publicHealthResponse(forwardedRequest, path);
					if (health) return health;
					if (
						path === "/api/health" &&
						(forwardedRequest.method === "GET" || forwardedRequest.method === "HEAD")
					)
						return serveEditor(forwardedRequest);
					const policy = serveAnalyticsPolicy(
						forwardedRequest,
						environment,
						environment.CANONICAL_ORIGIN,
					);
					if (policy) return policy;
					if (path.startsWith("/videos/")) {
						const sample = servePublicVideoSample(
							forwardedRequest,
							environment.ASSETS,
							executionContext,
						);
						if (sample) return sample;
					}
					const metadata = servePublicMetadata(forwardedRequest, environment.ASSETS, url);
					if (metadata) {
						const response = await metadata;
						if (response) return response;
					}
					const editor = editorRequestKind(forwardedRequest.method, path);
					const original =
						path === "/api/media/original" &&
						(forwardedRequest.method === "GET" || forwardedRequest.method === "HEAD");
					const events =
						path.startsWith("/api/media/jobs/") && mediaJobEventsRoute(forwardedRequest);
					const editorPage =
						forwardedRequest.method === "GET" &&
						(isImageEditorPath(path) ||
							path === "/onboarding" ||
							path === "/assets" ||
							/^\/(?:edits|history)(?:\/[\w-]{1,128})?$/.test(path));
					const direct = Boolean(editor || original || callbackIngress || events);
					const imageAccess =
						editor === "upload" || callbackIngress?.archivesImage ? "image-write" : "read";
					const renderWebsite = (documentRequest: Request) => {
						// Navigation and readiness need the same live video gates as the editor.
						const needsVideo =
							!direct || editor === "readiness" || path === VIDEO_NAVIGATION_RPC_PATH;
						const runtimeEnvironment = needsVideo
							? hydrateVideoRuntimeEnvironment(environment)
							: environment;
						if (!runtimeEnvironment.HYPERDRIVE?.connectionString || !runtimeEnvironment.IMAGES) {
							throw new Error("WEBSITE_WORKER_BINDINGS_REQUIRED");
						}
						const processor = createCloudflareImagesProcessor(runtimeEnvironment.IMAGES);
						const database = createWorkerDatabaseScope(
							runtimeEnvironment.HYPERDRIVE.connectionString,
							{
								// Auth and balance can use the same one-connection reader during SSR.
								direct: direct || editorPage,
								maxConnections: databasePoolSizeForRequest(documentRequest),
							},
						);
						return runScopedWorkerRequest(
							documentRequest,
							runtimeEnvironment,
							executionContext,
							{
								run: (callback) =>
									database.run(() =>
										runWithImageProcessor(processor, () =>
											runWithCloudflareRemoteMedia(
												() =>
													runWithJobDispatchBinding(runtimeEnvironment.JOBS_DISPATCH, () =>
														runWithMediaJobEvents(runtimeEnvironment.MEDIA_JOB_EVENTS, () =>
															needsVideo && runtimeEnvironment.VIDEO_WORKFLOW
																? runWithVideoWorkflowBinding(
																		runtimeEnvironment.VIDEO_WORKFLOW,
																		callback,
																		{
																			r2: Boolean(runtimeEnvironment.VIDEO_MEDIA_BUCKET),
																			hyperdrive: Boolean(
																				runtimeEnvironment.HYPERDRIVE?.connectionString,
																			),
																			uploadCors:
																				runtimeEnvironment.VIDEO_V1_UPLOAD_CORS_READY === "true",
																		},
																	)
																: callback(),
														),
													),
												runtimeEnvironment.VIDEO_MEDIA_BUCKET,
												imageAccess,
											),
										),
									),
								dispose: () => database.dispose(),
							},
							(request, environment, context) =>
								// Keep the same DB scope through all registered descendants.
								runWithRequestDefer(
									(task) => context.waitUntil(task),
									// Return the upgrade untouched; OpenNext's HTTP bridge can drop response.webSocket.
									async () => {
										if (editor) return serveEditor(request);
										if (callbackIngress) return callbackIngress.handle(request);
										if (events) {
											const { serveMediaJobEvents } =
												await import("@repo/api/modules/media/job-events");
											return serveMediaJobEvents(request);
										}
										if (original) {
											const { serveProviderOriginal } =
												await import("@repo/api/modules/media/provider-original");
											return serveProviderOriginal(request);
										}
										return openNextWorker.fetch(request, environment, context);
									},
								),
							original ? "original" : direct ? "direct-json" : "stream",
						);
					};
					if (path !== "/" && path !== "/create") return renderWebsite(forwardedRequest);
					return serveAnonymousDocument(forwardedRequest, executionContext, renderWebsite, {
						version: environment.WEBSITE_VERSION?.id,
						assets: environment.ASSETS,
						url,
					});
				},
				environment.PAYMENT_WEBHOOK_INGRESS_ORIGIN,
			);
		return runWithCloudflareFreeEligibility(
			(request as Request & { cf?: { country?: unknown } }).cf?.country,
			() =>
				callbackIngress
					? callbackIngress.timing.measure("callback.ingress.total", forward)
					: forward(),
		);
	},
};

// @ts-ignore OpenNext generates these cache Durable Object classes during the build.
export { DOQueueHandler, DOShardedTagCache } from "./.open-next/worker.js";
