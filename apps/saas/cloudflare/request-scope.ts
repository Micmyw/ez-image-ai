export interface WorkerExecutionContext {
	waitUntil(promise: Promise<unknown>): void;
	passThroughOnException(): void;
}

export interface WorkerRequestScope {
	run<T>(callback: () => T): T;
	dispose(): Promise<unknown>;
}

const GUEST_UPLOAD_COMPLETION_PATH = "/api/media/guest-drafts/upload-completions";

export async function runScopedWorkerRequest<Environment>(
	request: Request,
	environment: Environment,
	executionContext: WorkerExecutionContext,
	scope: WorkerRequestScope,
	handler: (
		request: Request,
		environment: Environment,
		executionContext: WorkerExecutionContext,
	) => Promise<Response>,
): Promise<Response> {
	const guestCompletion =
		request.method === "POST" &&
		request.url.includes(GUEST_UPLOAD_COMPLETION_PATH) &&
		new URL(request.url).pathname === GUEST_UPLOAD_COMPLETION_PATH;
	const trace = guestCompletion
		? {
				started: performance.now(),
				responseReadyMs: null as number | null,
				requestId: null as string | null,
				readStarted: false,
				chunkEnqueued: false,
			}
		: null;
	let bodyOutcome: "closed" | "canceled" | "error" = "error";
	function record(stage: string, outcome?: string) {
		if (!trace) return;
		try {
			console.info("guest.upload.worker", {
				requestId: trace.requestId,
				stage,
				outcome,
				responseReadyMs: trace.responseReadyMs,
				elapsedMs: performance.now() - trace.started,
			});
		} catch {
			// Telemetry must never interrupt stream or database cleanup.
		}
	}
	const pending = new Set<Promise<unknown>>();
	let closing = false;
	let allowDrain!: () => void;
	const drainReady = new Promise<void>((resolve) => {
		allowDrain = resolve;
	});
	function finishResponse() {
		if (trace) record("body-finished", bodyOutcome);
		allowDrain();
	}
	const lifetime = drainReady.then(async () => {
		// A registered task can register more work before it settles.
		while (pending.size) await Promise.allSettled([...pending]);
		closing = true;
		if (trace) record("background-drained");
		await scope.run(() => scope.dispose());
		if (trace) record("scope-disposed");
	});
	try {
		executionContext.waitUntil(lifetime);
	} catch (error) {
		// No handler or background work has started; release even if registration fails.
		allowDrain();
		// Preserve the registration error even when cleanup itself rejects.
		await lifetime.catch(() => {});
		throw error;
	}

	const context = new Proxy(executionContext, {
		get(target, property) {
			if (property === "waitUntil") {
				return (promise: Promise<unknown>) => {
					if (closing) throw new Error("WORKER_REQUEST_SCOPE_CLOSED");
					const task = Promise.resolve(promise);
					pending.add(task);
					void task.then(
						() => pending.delete(task),
						() => pending.delete(task),
					);
					target.waitUntil(task);
				};
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});

	try {
		const response = await scope.run(() => handler(request, environment, context));
		if (trace) {
			trace.requestId = response.headers.get("x-request-id");
			trace.responseReadyMs = performance.now() - trace.started;
			// Record boundaries as they happen: a canceled invocation may have no final log.
			record("response-ready");
		}
		// This endpoint serializes a finite JSON reply before returning it. OpenNext
		// registers its handler with waitUntil, as do the request's deferred DB writes.
		// Once those settle, delivering already serialized bytes needs no database.
		if (
			guestCompletion &&
			/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")
		) {
			allowDrain();
		}
		if (!response.body) {
			bodyOutcome = "closed";
			finishResponse();
			return response;
		}
		const reader = response.body.getReader();
		let streamFinished = false;
		const finishStream = () => {
			if (streamFinished) return;
			streamFinished = true;
			reader.releaseLock();
			finishResponse();
		};
		const body = new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					try {
						if (trace && !trace.readStarted) {
							trace.readStarted = true;
							record("body-read-started");
						}
						const chunk = await scope.run(() => reader.read());
						if (chunk.done) {
							controller.close();
							if (bodyOutcome !== "canceled") bodyOutcome = "closed";
							finishStream();
						} else {
							controller.enqueue(chunk.value);
							if (trace && !trace.chunkEnqueued) {
								trace.chunkEnqueued = true;
								record("first-chunk-enqueued");
							}
						}
					} catch (error) {
						controller.error(error);
						finishStream();
					}
				},
				async cancel(reason) {
					bodyOutcome = "canceled";
					if (trace) record("body-cancel-started");
					try {
						await scope.run(() => reader.cancel(reason));
					} finally {
						finishStream();
					}
				},
			},
			{ highWaterMark: 0 },
		);
		return new Response(body, response);
	} catch (error) {
		if (trace) record("response-error");
		allowDrain();
		throw error;
	}
}
