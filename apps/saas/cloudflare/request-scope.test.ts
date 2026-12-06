import { AsyncLocalStorage } from "node:async_hooks";

import {
	getRequestDefer,
	runWithRequestDefer,
	type RequestDefer,
} from "@repo/utils/request-lifecycle";
import { describe, expect, it, vi } from "vitest";

import { runScopedWorkerRequest, type WorkerExecutionContext } from "./request-scope";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((onResolve, onReject) => {
		resolve = onResolve;
		reject = onReject;
	});
	return { promise, resolve, reject };
}

function setup() {
	const storage = new AsyncLocalStorage<string>();
	const dispose = vi.fn(async () => {});
	const tasks: Promise<unknown>[] = [];
	const context: WorkerExecutionContext = {
		waitUntil: (promise) => tasks.push(promise),
		passThroughOnException: vi.fn(),
	};
	const scope = {
		run: <T>(callback: () => T) => storage.run("request-database", callback),
		dispose,
	};
	return { storage, dispose, tasks, context, scope };
}

describe("Workers request resource lifetime", () => {
	it.each([
		["/api/media/guest-drafts/upload-completions", "application/json; charset=utf-8", true],
		["/api/media/guest-drafts/upload-completions", "text/event-stream", false],
		["/api/media/guest-drafts/upload-preparations", "application/json", false],
	] as const)(
		"releases the database independently of an unread completion JSON (%s, %s)",
		async (path, contentType, earlyRelease) => {
			using log = vi.spyOn(console, "info").mockImplementation(() => {});
			const state = setup();
			const parent = deferred<void>();
			const child = deferred<void>();
			const childAdded = deferred<void>();
			const response = await runScopedWorkerRequest(
				new Request(`https://example.test${path}`, { method: "POST" }),
				{},
				state.context,
				state.scope,
				async (_request, _env, context) => {
					context.waitUntil(
						parent.promise.then(() => {
							context.waitUntil(child.promise);
							childAdded.resolve();
						}),
					);
					return new Response('{"status":"PENDING"}', { headers: { "content-type": contentType } });
				},
			);
			expect(state.dispose).not.toHaveBeenCalled();
			parent.resolve();
			await childAdded.promise;
			expect(state.dispose).not.toHaveBeenCalled();
			child.resolve();
			await new Promise<void>((resolve) => setImmediate(resolve));
			if (earlyRelease) {
				// A client can disappear without a pull/cancel callback on the returned body.
				expect(state.dispose).toHaveBeenCalledOnce();
				expect(log).not.toHaveBeenCalledWith(
					"guest.upload.worker",
					expect.objectContaining({ stage: "body-finished" }),
				);
			} else {
				expect(state.dispose).not.toHaveBeenCalled();
			}
			expect(await response.text()).toBe('{"status":"PENDING"}');
			await Promise.all(state.tasks);
			expect(state.dispose).toHaveBeenCalledOnce();
		},
	);
	it("distinguishes a returned response, a blocked first read, and an enqueued reply", async () => {
		const bodyFinished = deferred<void>();
		using log = vi.spyOn(console, "info").mockImplementation((name, row) => {
			if (name === "guest.upload.worker" && row?.stage === "body-finished") bodyFinished.resolve();
		});
		const state = setup();
		const wake = deferred<void>();
		const upstreamRead = deferred<void>();
		let source!: ReadableStreamDefaultController<Uint8Array>;
		const body = new ReadableStream<Uint8Array>(
			{
				start(controller) {
					source = controller;
				},
				pull() {
					upstreamRead.resolve();
				},
			},
			{ highWaterMark: 0 },
		);
		const response = await runScopedWorkerRequest(
			new Request("https://example.test/api/media/guest-drafts/upload-completions", {
				method: "POST",
			}),
			{},
			state.context,
			state.scope,
			async (_request, _env, context) => {
				context.waitUntil(wake.promise);
				return new Response(body, { headers: { "x-request-id": "guest-test" } });
			},
		);
		const stages = () =>
			log.mock.calls.filter(([name]) => name === "guest.upload.worker").map(([, row]) => row.stage);
		expect(stages()).toEqual(["response-ready"]);
		const reader = response.body!.getReader();
		const first = reader.read();
		await upstreamRead.promise;
		expect(stages()).toEqual(["response-ready", "body-read-started"]);
		source.enqueue(new Uint8Array([1]));
		await first;
		expect(stages()).toEqual(["response-ready", "body-read-started", "first-chunk-enqueued"]);
		source.close();
		await reader.read();
		await bodyFinished.promise;
		expect(stages().at(-1)).toBe("body-finished");
		expect(state.dispose).not.toHaveBeenCalled();
		wake.resolve();
		await Promise.all(state.tasks);
		expect(stages().slice(-2)).toEqual(["background-drained", "scope-disposed"]);
	});

	it("records cancellation even while the upstream cancel is still pending", async () => {
		using log = vi.spyOn(console, "info").mockImplementation(() => {});
		const state = setup();
		const release = deferred<void>();
		const cancelStarted = deferred<void>();
		const response = await runScopedWorkerRequest(
			new Request("https://example.test/api/media/guest-drafts/upload-completions", {
				method: "POST",
			}),
			{},
			state.context,
			state.scope,
			async () =>
				new Response(
					new ReadableStream({
						cancel() {
							cancelStarted.resolve();
							return release.promise;
						},
					}),
				),
		);
		const cancel = response.body!.cancel();
		await cancelStarted.promise;
		expect(log).toHaveBeenCalledWith(
			"guest.upload.worker",
			expect.objectContaining({ stage: "body-cancel-started" }),
		);
		expect(state.dispose).not.toHaveBeenCalled();
		release.resolve();
		await cancel;
		await Promise.all(state.tasks);
		expect(log).toHaveBeenCalledWith(
			"guest.upload.worker",
			expect.objectContaining({ stage: "body-finished", outcome: "canceled" }),
		);
	});
	it.each([
		["/api/media/guest-drafts/upload-completions", "POST", true],
		["/api/media/guest-drafts/upload-preparations", "POST", false],
		["/api/media/guest-drafts/upload-completions", "GET", false],
	] as const)(
		"reports stream and background completion separately for %s %s",
		async (path, method, traced) => {
			const log = vi.spyOn(console, "info").mockImplementation(() => {});
			const state = setup();
			const wake = deferred<void>();
			try {
				const response = await runScopedWorkerRequest(
					new Request(`https://example.test${path}`, { method }),
					{},
					state.context,
					state.scope,
					async (_request, _env, context) => {
						context.waitUntil(wake.promise);
						return new Response("ready", { headers: { "x-request-id": "test-request" } });
					},
				);
				expect(await response.text()).toBe("ready");
				expect(state.dispose).not.toHaveBeenCalled();
				if (traced)
					expect(log).toHaveBeenCalledWith(
						"guest.upload.worker",
						expect.objectContaining({
							requestId: "test-request",
							stage: "body-finished",
							outcome: "closed",
						}),
					);
				expect(log).not.toHaveBeenCalledWith(
					"guest.upload.worker",
					expect.objectContaining({ stage: "scope-disposed" }),
				);
				wake.resolve();
				await Promise.all(state.tasks);
				if (traced)
					expect(log).toHaveBeenCalledWith(
						"guest.upload.worker",
						expect.objectContaining({
							requestId: "test-request",
							stage: "scope-disposed",
							elapsedMs: expect.any(Number),
						}),
					);
				else expect(log).not.toHaveBeenCalled();
			} finally {
				wake.resolve();
				log.mockRestore();
			}
		},
	);
	it("returns admission before a registered wake and holds DB scope after response cancellation", async () => {
		const state = setup();
		const wake = deferred<void>();
		let registered!: Promise<unknown>;
		const response = await runScopedWorkerRequest(
			new Request("https://example.test/submit"),
			{},
			state.context,
			state.scope,
			async (_request, _environment, context) =>
				runWithRequestDefer(
					(task) => context.waitUntil(task),
					async () => {
						registered = wake.promise.then(() => {
							expect(state.storage.getStore()).toBe("request-database");
							expect(state.dispose).not.toHaveBeenCalled();
						});
						getRequestDefer()!(registered);
						return new Response("accepted", { status: 201 });
					},
				),
		);
		expect(response.status).toBe(201);
		await response.body!.cancel("response lost");
		expect(state.dispose).not.toHaveBeenCalled();
		wake.resolve();
		await registered;
		await Promise.all(state.tasks);
		expect(state.dispose).toHaveBeenCalledTimes(1);
		expect(getRequestDefer()).toBeUndefined();
	});

	it("isolates request-local wake and derived task registration across concurrent requests", async () => {
		const storage = new AsyncLocalStorage<string>();
		const create = async (id: string) => {
			const wake = deferred<void>();
			const child = deferred<void>();
			const tasks: Promise<unknown>[] = [];
			const dispose = vi.fn(async () => {
				expect(storage.getStore()).toBe(id);
			});
			await runScopedWorkerRequest(
				new Request(`https://example.test/${id}`),
				{},
				{ waitUntil: (task) => tasks.push(task), passThroughOnException() {} },
				{ run: (callback) => storage.run(id, callback), dispose },
				async (_request, _environment, context) =>
					runWithRequestDefer(
						(task) => context.waitUntil(task),
						async () => {
							getRequestDefer()!(
								wake.promise.then(() => {
									expect(storage.getStore()).toBe(id);
									getRequestDefer()!(
										child.promise.then(() => {
											expect(storage.getStore()).toBe(id);
											expect(dispose).not.toHaveBeenCalled();
										}),
									);
								}),
							);
							return new Response(null, { status: 204 });
						},
					),
			);
			return { wake, child, dispose, tasks };
		};
		const [a, b] = await Promise.all([create("a"), create("b")]);
		b.wake.resolve();
		await b.wake.promise;
		await Promise.resolve();
		b.child.resolve();
		await Promise.all(b.tasks);
		expect(b.dispose).toHaveBeenCalledTimes(1);
		expect(a.dispose).not.toHaveBeenCalled();
		a.wake.resolve();
		await a.wake.promise;
		await Promise.resolve();
		a.child.reject(new Error("child failed"));
		await Promise.allSettled(a.tasks);
		expect(a.dispose).toHaveBeenCalledTimes(1);
		expect(getRequestDefer()).toBeUndefined();
	});

	it("releases scope and does not admit a request when initial lifetime registration throws", async () => {
		const state = setup();
		const failure = new Error("registration unavailable");
		state.context.waitUntil = () => {
			throw failure;
		};
		const handler = vi.fn();
		await expect(
			runScopedWorkerRequest(
				new Request("https://example.test/"),
				{},
				state.context,
				state.scope,
				handler,
			),
		).rejects.toBe(failure);
		expect(handler).not.toHaveBeenCalled();
		expect(state.dispose).toHaveBeenCalledTimes(1);
	});

	it("retains pending tasks when the platform rejects secondary registration", async () => {
		const state = setup();
		const wake = deferred<void>();
		state.context.waitUntil = vi
			.fn()
			.mockImplementationOnce((task) => state.tasks.push(task))
			.mockImplementation(() => {
				throw new Error("registration failed");
			});
		await runScopedWorkerRequest(
			new Request("https://example.test/"),
			{},
			state.context,
			state.scope,
			async (_request, _environment, context) => {
				expect(() => context.waitUntil(wake.promise)).toThrow("registration failed");
				return new Response(null, { status: 204 });
			},
		);
		expect(state.dispose).not.toHaveBeenCalled();
		wake.resolve();
		await Promise.all(state.tasks);
		expect(state.dispose).toHaveBeenCalledTimes(1);
	});

	it("shares the registrar across independent server module copies", async () => {
		vi.resetModules();
		const otherCopy = await import("@repo/utils/request-lifecycle");
		const register = vi.fn<RequestDefer>();
		await runWithRequestDefer(register, async () => {
			await Promise.resolve();
			expect(otherCopy.getRequestDefer()).toBe(register);
		});
		expect(otherCopy.getRequestDefer()).toBeUndefined();
	});

	it("rejects late registration after disposal", async () => {
		const state = setup();
		let context!: WorkerExecutionContext;
		await runScopedWorkerRequest(
			new Request("https://example.test/"),
			{},
			state.context,
			state.scope,
			async (_request, _environment, scoped) => {
				context = scoped;
				return new Response(null, { status: 204 });
			},
		);
		await Promise.all(state.tasks);
		expect(() => context.waitUntil(Promise.resolve())).toThrow("WORKER_REQUEST_SCOPE_CLOSED");
		expect(state.dispose).toHaveBeenCalledTimes(1);
	});

	it("finishes cancellation during an outstanding stream read while waiting for wake work", async () => {
		const state = setup();
		const wake = deferred<void>();
		const cancel = vi.fn();
		const response = await runScopedWorkerRequest(
			new Request("https://example.test/"),
			{},
			state.context,
			state.scope,
			async (_request, _environment, context) => {
				context.waitUntil(wake.promise);
				return new Response(new ReadableStream({ cancel }, { highWaterMark: 0 }));
			},
		);
		const reader = response.body!.getReader();
		const read = reader.read();
		await Promise.resolve();
		await reader.cancel("client disconnected");
		await read;
		expect(cancel).toHaveBeenCalledWith("client disconnected");
		expect(state.dispose).not.toHaveBeenCalled();
		wake.resolve();
		await Promise.all(state.tasks);
		expect(state.dispose).toHaveBeenCalledTimes(1);
	});
	it("keeps request scope through lazy response streaming and disposes after completion", async () => {
		const state = setup();
		const response = await runScopedWorkerRequest(
			new Request("https://example.test/"),
			{},
			state.context,
			state.scope,
			async () => {
				expect(state.storage.getStore()).toBe("request-database");
				return new Response(
					new ReadableStream(
						{
							pull(controller) {
								expect(state.storage.getStore()).toBe("request-database");
								controller.enqueue(new TextEncoder().encode("complete"));
								controller.close();
							},
						},
						{ highWaterMark: 0 },
					),
					{ status: 201, headers: { "x-request-test": "preserved" } },
				);
			},
		);
		expect(state.dispose).not.toHaveBeenCalled();
		expect(response.status).toBe(201);
		expect(response.headers.get("x-request-test")).toBe("preserved");
		expect(await response.text()).toBe("complete");
		await Promise.all(state.tasks);
		expect(state.dispose).toHaveBeenCalledTimes(1);
	});

	it("waits for registered background work and work it registers before disposal", async () => {
		const state = setup();
		const first = deferred<void>();
		const second = deferred<void>();
		await runScopedWorkerRequest(
			new Request("https://example.test/"),
			{},
			state.context,
			state.scope,
			async (_request, _environment, context) => {
				context.waitUntil(first.promise.then(() => context.waitUntil(second.promise)));
				return new Response(null, { status: 204 });
			},
		);
		expect(state.dispose).not.toHaveBeenCalled();
		first.resolve();
		await first.promise;
		await Promise.resolve();
		expect(state.dispose).not.toHaveBeenCalled();
		second.resolve();
		await Promise.all(state.tasks);
		expect(state.dispose).toHaveBeenCalledTimes(1);
	});

	it("disposes on client cancellation while preserving the stream cancellation reason", async () => {
		const state = setup();
		const cancel = vi.fn();
		const response = await runScopedWorkerRequest(
			new Request("https://example.test/"),
			{},
			state.context,
			state.scope,
			async () => new Response(new ReadableStream({ cancel })),
		);
		await response.body?.cancel("client disconnected");
		await Promise.all(state.tasks);
		expect(cancel).toHaveBeenCalledWith("client disconnected");
		expect(state.dispose).toHaveBeenCalledTimes(1);
	});

	it("disposes after handler failure without replacing the handler error", async () => {
		const state = setup();
		const failure = new Error("handler failed");
		await expect(
			runScopedWorkerRequest(
				new Request("https://example.test/"),
				{},
				state.context,
				state.scope,
				async () => {
					throw failure;
				},
			),
		).rejects.toBe(failure);
		await Promise.all(state.tasks);
		expect(state.dispose).toHaveBeenCalledTimes(1);
	});

	it("releases resources when background work rejects", async () => {
		const state = setup();
		const background = deferred<void>();
		await runScopedWorkerRequest(
			new Request("https://example.test/"),
			{},
			state.context,
			state.scope,
			async (_request, _environment, context) => {
				context.waitUntil(background.promise);
				return new Response(null, { status: 204 });
			},
		);
		background.reject(new Error("background failed"));
		await Promise.allSettled(state.tasks);
		expect(state.dispose).toHaveBeenCalledTimes(1);
	});

	it("isolates concurrent requests even when their streams are consumed in reverse order", async () => {
		const storage = new AsyncLocalStorage<string>();
		const tasks: Promise<unknown>[] = [];
		const createResponse = (id: string) =>
			runScopedWorkerRequest(
				new Request(`https://example.test/${id}`),
				{},
				{ waitUntil: (promise) => tasks.push(promise), passThroughOnException() {} },
				{ run: (callback) => storage.run(id, callback), dispose: async () => {} },
				async () =>
					new Response(
						new ReadableStream(
							{
								pull(controller) {
									controller.enqueue(new TextEncoder().encode(storage.getStore()));
									controller.close();
								},
							},
							{ highWaterMark: 0 },
						),
					),
			);
		const [first, second] = await Promise.all([createResponse("first"), createResponse("second")]);
		expect(await second.text()).toBe("second");
		expect(await first.text()).toBe("first");
		await Promise.all(tasks);
		expect(storage.getStore()).toBeUndefined();
	});

	it("disposes after a streamed response fails", async () => {
		const state = setup();
		const failure = new Error("stream failed");
		const response = await runScopedWorkerRequest(
			new Request("https://example.test/"),
			{},
			state.context,
			state.scope,
			async () =>
				new Response(
					new ReadableStream(
						{
							pull(controller) {
								controller.error(failure);
							},
						},
						{ highWaterMark: 0 },
					),
				),
		);
		await expect(response.text()).rejects.toBe(failure);
		await Promise.all(state.tasks);
		expect(state.dispose).toHaveBeenCalledTimes(1);
	});
});
