import { AsyncLocalStorage } from "node:async_hooks";

export interface WorkerExecutionContext {
	waitUntil(promise: Promise<unknown>): void;
	passThroughOnException(): void;
}

export interface WorkerRequestScope {
	run<T>(callback: () => T): T;
	dispose(): Promise<unknown>;
}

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
	responseMode: "stream" | "direct-json" | "original" = "stream",
): Promise<Response> {
	// Register the lifetime inside the request's original bindings. Re-entering
	// the whole Worker stack on disposal and on every pull recreates all scopes.
	try {
		return scope.run(serve);
	} catch (error) {
		// Synchronous setup failed before serve could register its lifetime.
		await scope.dispose().catch(() => {});
		throw error;
	}

	async function serve() {
		let pending: Set<Promise<unknown>> | undefined;
		let closing = false;
		let allowDrain!: () => void;
		const drainReady = new Promise<void>((resolve) => {
			allowDrain = resolve;
		});
		const lifetime = drainReady.then(async () => {
			// A registered task can register more work before it settles.
			while (pending?.size) await Promise.allSettled([...pending]);
			closing = true;

			await scope.dispose();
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

		function waitUntil(promise: Promise<unknown>) {
			if (closing) throw new Error("WORKER_REQUEST_SCOPE_CLOSED");
			const task = Promise.resolve(promise);
			const tasks = (pending ??= new Set());
			tasks.add(task);
			const settled = () => tasks.delete(task);
			void task.then(settled, settled);
			executionContext.waitUntil(task);
		}

		// OpenNext may use additional platform methods. Direct handlers only
		// register background work, so avoid a Proxy on that path.
		const context =
			responseMode !== "stream"
				? { waitUntil, passThroughOnException: () => executionContext.passThroughOnException() }
				: new Proxy(executionContext, {
						get(target, property) {
							if (property === "waitUntil") return waitUntil;
							const value = Reflect.get(target, property, target);
							return typeof value === "function" ? value.bind(target) : value;
						},
					});

		try {
			const response = await handler(request, environment, context);
			// Direct handlers serialize JSON and the original handler finishes its final
			// revocation read before returning the private byte stream.
			// Deferred work is still drained, but the network reader has no database work.
			if (
				!response.body ||
				responseMode === "original" ||
				(responseMode === "direct-json" &&
					/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? ""))
			) {
				allowDrain();
				return response;
			}
			const inRequest = AsyncLocalStorage.snapshot();
			const reader = response.body.getReader();
			let streamFinished = false;
			const finishStream = () => {
				if (streamFinished) return;
				streamFinished = true;
				reader.releaseLock();
				allowDrain();
			};
			const body = new ReadableStream<Uint8Array>(
				{
					async pull(controller) {
						try {
							const chunk = await inRequest(() => reader.read());
							if (chunk.done) {
								controller.close();

								finishStream();
							} else {
								controller.enqueue(chunk.value);
							}
						} catch (error) {
							controller.error(error);
							finishStream();
						}
					},
					async cancel(reason) {
						try {
							await inRequest(() => reader.cancel(reason));
						} finally {
							finishStream();
						}
					},
				},
				{ highWaterMark: 0 },
			);
			return new Response(body, response);
		} catch (error) {
			allowDrain();
			throw error;
		}
	}
}
