import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	mode: undefined as "image" | "video" | undefined,
	visible: true,
	loaded: true,
	user: { id: "owner-a", isAnonymous: false } as { id: string; isAnonymous: boolean } | null,
	store: vi.fn(),
	list: vi.fn(),
	summaries: vi.fn(),
	assets: vi.fn(),
	poll: vi.fn(),
	detail: vi.fn(),
	mutation: vi.fn(),
	read: vi.fn(),
	client: null as QueryClient | null,
}));
vi.mock("react", async (original) => ({
	...(await original<typeof import("react")>()),
	useCallback: (callback: unknown) => callback,
	useRef: (current: unknown) => ({ current }),
	useSyncExternalStore: fixture.store,
}));
vi.mock("./use-job-events", () => ({ useJobEvents: vi.fn() }));
vi.mock("@auth/hooks/use-session", () => ({
	useSession: () => ({ user: fixture.user, loaded: fixture.loaded }),
}));
vi.mock("../lib/generation-mode-context", () => ({
	useGenerationMode: () => (fixture.mode ? { mode: fixture.mode } : null),
}));
vi.mock("./use-page-visible", () => ({ usePageVisible: () => fixture.visible }));
vi.mock("@tanstack/react-query", async (original) => ({
	...(await original<typeof import("@tanstack/react-query")>()),
	useInfiniteQuery: fixture.list,
	useQueryClient: () => fixture.client,
	useQuery: (options: { queryKey: unknown[] }) =>
		options.queryKey[0] === "media-history-progress"
			? fixture.poll(options)
			: fixture.detail(options),
	useMutation: fixture.mutation,
}));
vi.mock("@shared/lib/orpc-client", () => ({
	orpcClient: {
		media: { listJobs: fixture.summaries, getJob: fixture.read, listAssets: fixture.assets },
	},
}));

import { jobQueryKey } from "../lib/job-status";
import { useAssets } from "./use-assets";
import { useEditSession } from "./use-edit-session";
import { useEditSessions } from "./use-edit-sessions";
import { useCachedJobStage, useJob, useTrackedJobReference } from "./use-job";
import { useJobEvents } from "./use-job-events";
import { jobHistoryQueryOptions, useJobHistory } from "./use-job-history";

beforeEach(() => {
	vi.clearAllMocks();
	fixture.mode = undefined;
	fixture.visible = true;
	fixture.loaded = true;
	fixture.user = { id: "owner-a", isAnonymous: false };
	fixture.store.mockImplementation((_, read) => read());
	fixture.client = new QueryClient();
	fixture.detail.mockReturnValue({});
	fixture.mutation.mockReturnValue({});
	fixture.list.mockReturnValue({
		isSuccess: true,
		data: { pages: [{ items: [activeRow("job")] }] },
	});
	fixture.summaries.mockResolvedValue({ items: [], nextCursor: null });
});
afterEach(() => {
	fixture.client!.clear();
});

describe("edit history ownership", () => {
	it("isolates private asset pages and stops showing stale items on loss of access", async () => {
		expect(useAssets("image").data).toBeDefined();
		const first = fixture.list.mock.calls[0][0];
		const { signal } = new AbortController();
		await first.queryFn({ pageParam: "next", signal });
		expect(fixture.assets).toHaveBeenCalledExactlyOnceWith(
			{ kind: "image", cursor: "next", limit: 24 },
			{ signal },
		);
		fixture.user = { id: "owner-b", isAnonymous: false };
		useAssets("image");
		expect(fixture.list.mock.lastCall![0].queryKey).not.toEqual(first.queryKey);
		fixture.loaded = false;
		expect(useAssets("image").data).toBeUndefined();
		expect(fixture.list.mock.lastCall![0].enabled).toBe(false);
		fixture.loaded = true;
		fixture.user.isAnonymous = true;
		expect(useAssets("image").data).toBeUndefined();
		expect(fixture.list.mock.lastCall![0].enabled).toBe(false);
		fixture.user.isAnonymous = false;
		const error = { code: "FORBIDDEN" };
		fixture.list.mockReturnValue({ error, data: { pages: [{}] }, hasNextPage: true });
		expect(useAssets("image")).toMatchObject({ error, data: undefined, hasNextPage: false });
		expect(first.retry(0, error)).toBe(false);
	});

	it("patches a successful rename without resurrecting errors or replacing a newer access check", async () => {
		const client = fixture.client!;
		useEditSession("session");
		const key = fixture.detail.mock.calls[0][0].queryKey;
		const rename = fixture.mutation.mock.calls[0][0];
		const before = { id: "session", title: "old", updatedAt: "1", versions: [{ id: "job" }] };
		const update = { id: "session", title: "new", updatedAt: "2" };
		const invalidate = vi.spyOn(client, "invalidateQueries");
		client.setQueryData(key, before);
		await rename.onSuccess(update, "new", "owner-b");
		expect(client.getQueryData(key)).toEqual(before);
		await rename.onSuccess(update, "new", rename.onMutate());
		expect(client.getQueryData(key)).toEqual({ ...before, ...update });
		expect(invalidate).toHaveBeenCalledExactlyOnceWith({
			queryKey: ["media-edit-sessions", "owner-a"],
			refetchType: "none",
		});
		const denied = new Error("NOT_FOUND");
		await expect(
			client.fetchQuery({
				queryKey: key,
				queryFn: async () => {
					throw denied;
				},
				retry: false,
			}),
		).rejects.toBe(denied);
		await rename.onSuccess({ ...update, updatedAt: "3" }, "new", "owner-a");
		expect(client.getQueryState(key)?.status).toBe("error");
		const refresh = client.fetchQuery({
			queryKey: key,
			queryFn: async () => ({ ...before, versions: [] }),
		});
		await rename.onSuccess({ ...update, updatedAt: "4" }, "new", "owner-a");
		await refresh;
		expect(invalidate).toHaveBeenCalledWith({ queryKey: key, exact: true });
		expect(client.getQueryData(key)).toMatchObject({ versions: [] });
	});
	it("does not reuse another user’s queries or surface denied versions", () => {
		fixture.detail.mockReturnValue({ data: { id: "private" }, isError: true });
		fixture.list.mockReturnValue({ data: { pages: ["private"] }, isError: true });
		for (const id of ["owner-a", "owner-b", null]) {
			fixture.user = id ? { id, isAnonymous: false } : null;
			expect(useEditSession("session").data).toBeUndefined();
			expect(useEditSessions().data).toBeUndefined();
			expect(fixture.detail.mock.calls.at(-1)![0]).toMatchObject({
				enabled: !!id,
				queryKey: ["media-edit-session", id, "session"],
			});
			expect(fixture.list.mock.calls.at(-1)![0]).toMatchObject({
				enabled: !!id,
				queryKey: ["media-edit-sessions", id],
			});
		}
	});
});

describe("read-only editor dock", () => {
	const key = jobQueryKey("job", "owner-a");
	const ready = { id: "job", status: "FINALIZING", assets: [{ id: "preview" }] };

	it("shares only the active authorized input and resumes on a mismatch, read failure or unmount", async () => {
		const client = fixture.client!;
		const visibleUntil = Date.now() + 60_000;
		const expires = new Date(visibleUntil).toISOString();
		const pending = {
			id: "job",
			status: "RESERVED",
			inputReferenceState: "VERIFYING",
			input: { sourceAssetId: "this-file" },
			inputAssets: [],
		};
		client.setQueryData(key, pending);
		expect(useTrackedJobReference("job", "owner-a", "this-file", expires)).toBeUndefined();
		const [subscribe, read] = fixture.store.mock.calls[0]!;
		const notify = vi.fn();
		const stop = subscribe(notify);
		const observer = new QueryObserver(client, { queryKey: key, staleTime: Infinity });
		const unmount = observer.subscribe(() => {});
		expect(read()).toBe("checking");
		expect(useTrackedJobReference("job", "owner-a", "replacement", expires)).toBeUndefined();
		expect(useTrackedJobReference("job", "owner-b", "this-file", expires)).toBeUndefined();
		expect(useTrackedJobReference("other", "owner-a", "this-file", expires)).toBeUndefined();
		expect(observer.getCurrentResult().isFetching).toBe(false);
		const approved = { ...pending, inputReferenceState: "READY" };
		const reservation = { ...approved, firstReadAt: Date.now() + 1_000 };
		client.setQueryData(key, reservation);
		expect(read()).toBe("checking");
		expect(useTrackedJobReference("job", "owner-a", "replacement", expires)).toBeUndefined();
		expect(useTrackedJobReference("job", "owner-b", "this-file", expires)).toBeUndefined();
		const asset = { id: "this-file", kind: "INPUT", visibleUntil };
		client.setQueryData(key, { ...approved, inputAssets: [asset] });
		expect(read()).toBe("ready");
		for (const mismatch of [
			{ kind: "OUTPUT" },
			{ id: "other" },
			{ visibleUntil: visibleUntil - 1 },
			{ visibleUntil: visibleUntil + 1 },
		]) {
			client.setQueryData(key, { ...approved, inputAssets: [{ ...asset, ...mismatch }] });
			expect(read()).toBeUndefined();
		}
		for (const inputReferenceState of ["READY", "EXPIRED", "UNAVAILABLE"]) {
			client.setQueryData(key, { ...pending, inputReferenceState });
			expect(read()).toBeUndefined();
		}
		const rejected = {
			...pending,
			status: "FAILED",
			inputReferenceState: "UNAVAILABLE",
			moderationStage: "input",
			moderationReason: "restrictedContent",
			failureReason: "CONTENT_NOT_ALLOWED",
		};
		client.setQueryData(key, rejected);
		expect(read()).toBe("blocked");
		expect(useTrackedJobReference("job", "owner-b", "this-file", expires)).toBeUndefined();
		expect(useTrackedJobReference("job", "owner-a", "replacement", expires)).toBeUndefined();
		for (const mismatch of [
			{ status: "FINALIZING" },
			{ inputReferenceState: "EXPIRED" },
			{ moderationStage: "output" },
			{ moderationReason: null },
			{ failureReason: "SAFETY_CHECK_UNAVAILABLE" },
		]) {
			client.setQueryData(key, { ...rejected, ...mismatch });
			expect(read()).toBeUndefined();
		}
		client.setQueryData(key, { ...pending, status: "CANCELED" });
		expect(read()).toBeUndefined();
		client.setQueryData(key, reservation);
		await expect(
			client.fetchQuery({
				queryKey: key,
				queryFn: async () => {
					throw new Error("offline");
				},
				retry: false,
			}),
		).rejects.toThrow("offline");
		expect(read()).toBeUndefined();
		client.setQueryData(key, pending);
		expect(read()).toBe("checking");
		notify.mockClear();
		unmount();
		expect(notify).toHaveBeenCalled();
		expect(read()).toBeUndefined();
		expect(fixture.read).not.toHaveBeenCalled();
		stop();
	});

	it("follows the exact result cache entry without creating a query, event stream or settlement", () => {
		const client = fixture.client!;
		expect(useCachedJobStage("job")).toBeUndefined();
		const [subscribe, read, server] = fixture.store.mock.calls[0]!;
		const notify = vi.fn();
		const stop = subscribe(notify);
		expect(client.getQueryCache().getAll()).toHaveLength(0);
		client.setQueryData(jobQueryKey("job", "owner-b"), ready);
		client.setQueryData(jobQueryKey("other", "owner-a"), ready);
		expect(notify).not.toHaveBeenCalled();
		expect(read()).toBeUndefined();
		client.setQueryData(key, { ...ready, assets: [] });
		expect(notify).toHaveBeenCalled();
		expect(read()).toBe("finishing");
		client.setQueryData(key, ready);
		expect(read()).toBe("ready");
		expect(server()).toBeUndefined();
		expect(client.getQueryCache().find({ queryKey: key })?.getObserversCount()).toBe(0);
		expect(fixture.detail).not.toHaveBeenCalled();
		expect(fixture.read).not.toHaveBeenCalled();
		expect(useJobEvents).not.toHaveBeenCalled();
		notify.mockClear();
		client.removeQueries({ queryKey: key });
		expect(notify).toHaveBeenCalled();
		expect(read()).toBeUndefined();
		stop();
		notify.mockClear();
		client.setQueryData(key, ready);
		expect(notify).not.toHaveBeenCalled();
	});

	it.each(["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND"])(
		"hides cached progress after a %s response even when React Query keeps the result",
		async (code) => {
			const client = fixture.client!;
			client.setQueryData(key, ready);
			expect(useCachedJobStage("job")).toBe("ready");
			const error = Object.assign(new Error(code), { code });
			await expect(
				client.fetchQuery({ queryKey: key, queryFn: () => Promise.reject(error), retry: false }),
			).rejects.toBe(error);
			expect(client.getQueryData(key)).toEqual(ready);
			expect(useCachedJobStage("job")).toBeUndefined();
		},
	);

	it("does not reveal cached state across accounts, inactive modes or hidden pages", () => {
		fixture.client!.setQueryData(key, ready);
		fixture.mode = "video";
		expect(useCachedJobStage("job")).toBeUndefined();
		fixture.mode = "image";
		fixture.visible = false;
		expect(useCachedJobStage("job")).toBeUndefined();
		fixture.visible = true;
		fixture.loaded = false;
		expect(useCachedJobStage("job")).toBeUndefined();
		fixture.loaded = true;
		fixture.user = { id: "owner-b", isAnonymous: false };
		expect(useCachedJobStage("job")).toBeUndefined();
		fixture.user = { id: "owner-a", isAnonymous: true };
		expect(useCachedJobStage("job")).toBeUndefined();
		fixture.user = null;
		expect(useCachedJobStage("job")).toBeUndefined();
	});
});

function activeRow(id: string) {
	return {
		id,
		status: "PROVIDER_RUNNING",
		version: 1,
		outputCount: 0,
		creditsReserved: "5",
		creditsCharged: "0",
		creditsReleased: "0",
	};
}

describe("selected image and history polling", () => {
	function openList(
		ids: string[],
		filters: Parameters<typeof jobHistoryQueryOptions>[0] = {},
		owner = "owner-a",
	) {
		const client = fixture.client!;
		const key = jobHistoryQueryOptions(filters, owner).queryKey as readonly unknown[];
		const initialData = {
			pages: [{ items: ids.map(activeRow), nextCursor: "more" }],
			pageParams: [null],
		};
		client.setQueryData(key, initialData);
		const reload = vi
			.fn<() => Promise<typeof initialData>>()
			.mockRejectedValue({ code: "UNAUTHORIZED" });
		const observer = new QueryObserver<typeof initialData>(client, {
			queryKey: key,
			staleTime: Infinity,
			retry: false,
			queryFn: reload,
		});
		const close = observer.subscribe(() => {});
		const page = () => observer.getCurrentResult().data?.pages[0];
		return { key, close, page, reload, observer, initialData };
	}

	function queries() {
		useJob("job");
		useJobHistory({});
		const detail = fixture.detail.mock.calls.at(-1)![0];
		const history = fixture.poll.mock.calls.at(-1)![0];
		return { detail, history, signal: new AbortController().signal };
	}

	it("refreshes the union of visible rows once and merges only progress into each filter", async () => {
		const { detail, history, signal } = queries();
		const snapshot = {
			...activeRow("job"),
			assets: [{ id: "preview" }],
			input: { prompt: "private" },
		};
		const client = fixture.client!;
		client.setQueryData(detail.queryKey, snapshot);
		client.setQueryData(jobQueryKey("other", "owner-b"), snapshot);
		const recent = openList(["job", "other"], { recent: true });
		const archive = openList(["other", "third"], { status: "active" });
		const unrelated = openList(["another"], {}, "owner-b");
		openList(["closed"]).close();
		useJobHistory({ recent: true });
		expect(fixture.poll.mock.calls.at(-1)![0].queryKey).toEqual(history.queryKey);
		const initial = client.getQueryState(recent.key)!.dataUpdatedAt;
		fixture.summaries.mockResolvedValueOnce({
			items: [
				{
					...activeRow("other"),
					version: 2,
					status: "SUCCEEDED",
					creditsCharged: "5",
					outputCount: 1,
				},
				{ ...activeRow("third"), version: 0, status: "FAILED" },
				{ ...activeRow("another"), version: 2, status: "SUCCEEDED" },
			],
		});
		await history.queryFn({ signal });
		expect(fixture.summaries).toHaveBeenCalledExactlyOnceWith(
			{ jobIds: ["other", "third"] },
			{ signal },
		);
		expect(recent.page()?.items[0]).toEqual({ ...activeRow("job"), outputCount: 1 });
		expect(recent.page()?.items[1]).toMatchObject({ status: "SUCCEEDED", creditsCharged: "5" });
		expect(archive.page()).toEqual({ items: [activeRow("third")], nextCursor: "more" });
		expect(unrelated.page()?.items).toEqual([activeRow("another")]);
		expect(client.getQueryState(recent.key)?.dataUpdatedAt).toBe(initial);
		expect(fixture.read).not.toHaveBeenCalled();
		expect(client.getQueryData(jobQueryKey("other", "owner-a"))).toBeUndefined();
		expect(client.getQueryData(detail.queryKey)).toBe(snapshot);
	});

	it("does not publish older progress after a refresh, invalidation, unmount or cancellation", async () => {
		const { history, signal } = queries();
		const client = fixture.client!;
		const recent = openList(["job"], { recent: true });
		const filtered = openList(["job"], { status: "active" });
		const archive = openList(["job"]);
		const done = { items: [{ ...activeRow("job"), version: 4, status: "SUCCEEDED" }] };
		fixture.summaries.mockImplementationOnce(async () => {
			archive.close();
			await client.invalidateQueries({ queryKey: filtered.key, exact: true, refetchType: "none" });
			client.setQueryData(recent.key, {
				pages: [{ items: [{ ...activeRow("job"), version: 3 }] }],
				pageParams: [null],
			});
			return done;
		});
		await history.queryFn({ signal });
		expect(recent.page()?.items[0]?.version).toBe(3);
		expect(filtered.page()?.items).toEqual([activeRow("job")]);
		expect(client.getQueryState(archive.key)?.data).toMatchObject({
			pages: [{ items: [activeRow("job")] }],
		});
		const abort = new AbortController();
		fixture.summaries.mockImplementationOnce(async () => {
			abort.abort();
			return done;
		});
		await history.queryFn({ signal: abort.signal });
		expect(recent.page()?.items[0]?.version).toBe(3);
	});

	it("bounds 51 targeted updates, isolates failures and leaves stopped batches untouched", async () => {
		const { history, signal } = queries();
		const ids = Array.from({ length: 51 }, (_, i) => "id-" + i);
		const list = openList(ids);
		fixture.summaries
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce({ items: [{ ...activeRow(ids[50]!), status: "SUCCEEDED" }] });
		await history.queryFn({ signal });
		expect(fixture.summaries.mock.calls.map(([input]) => input.jobIds.length)).toEqual([50, 1]);
		expect(list.page()?.items[50]?.status).toBe("SUCCEEDED");
		expect(list.page()?.items[0]?.status).toBe("PROVIDER_RUNNING");
		const abort = new AbortController();
		fixture.summaries.mockImplementationOnce(async () => {
			abort.abort();
			return { items: [{ ...activeRow(ids[0]!), status: "SUCCEEDED" }] };
		});
		await history.queryFn({ signal: abort.signal });
		expect(list.page()?.items[0]?.status).toBe("PROVIDER_RUNNING");
		expect(fixture.summaries).toHaveBeenCalledTimes(3);
		expect(fixture.read).not.toHaveBeenCalled();
	});

	it("stops polling an omitted job and clears only the denied owner's cached lists", async () => {
		const { history, signal } = queries();
		const list = openList(["one", "removed"]);
		const client = fixture.client!;
		const key = ["media-jobs", { recent: true }, "owner-a"];
		const other = ["media-jobs", { recent: true }, "owner-b"];
		client.setQueryData(key, { pages: [] });
		client.setQueryData(other, { pages: [] });
		fixture.summaries.mockResolvedValueOnce({ items: [activeRow("one")] });
		await history.queryFn({ signal });
		expect(list.page()?.items).toEqual([activeRow("one")]);
		fixture.summaries.mockRejectedValueOnce({ code: "UNAUTHORIZED" });
		await history.queryFn({ signal });
		expect(fixture.summaries.mock.lastCall?.[0]).toEqual({ jobIds: ["one"] });
		expect(list.page()).toBeUndefined();
		expect(client.getQueryData(key)).toBeUndefined();
		expect(client.getQueryData(other)).toEqual({ pages: [] });
		expect(list.reload).not.toHaveBeenCalled();
		expect(list.observer.getCurrentResult().error).toMatchObject({ code: "UNAUTHORIZED" });
		list.reload.mockResolvedValueOnce(list.initialData);
		await list.observer.refetch();
		expect(list.page()?.items).toHaveLength(2);
		expect(list.reload).toHaveBeenCalledTimes(1);
	});

	it.each(["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND", "OFFLINE"])(
		"handles %s from a joined detail without repeating a denied request",
		async (code) => {
			const { detail, history, signal } = queries();
			const recent = openList(["job", "other"], { recent: true });
			const archive = openList(["job"], { status: "active" });
			const request = fixture.client!.fetchQuery({
				queryKey: detail.queryKey,
				queryFn: () => Promise.reject({ code }),
			});
			fixture.summaries.mockResolvedValueOnce({ items: [activeRow("other")] });
			await Promise.all([
				history.queryFn({ signal }),
				expect(request).rejects.toMatchObject({ code }),
			]);
			expect(fixture.summaries).toHaveBeenCalledExactlyOnceWith({ jobIds: ["other"] }, { signal });
			expect(recent.reload).not.toHaveBeenCalled();
			expect(archive.reload).not.toHaveBeenCalled();
			if (code === "OFFLINE") {
				expect(recent.page()?.items).toHaveLength(2);
				expect(archive.page()?.items).toHaveLength(1);
			} else if (code === "NOT_FOUND") {
				expect(recent.page()?.items).toEqual([activeRow("other")]);
				expect(archive.page()?.items).toEqual([]);
			} else {
				expect(recent.page()).toBeUndefined();
				expect(archive.page()).toBeUndefined();
			}
		},
	);

	it("does not restore a denied list from a slower page refresh", async () => {
		const { history, signal } = queries();
		const list = openList(["job"]);
		const recent = openList(["job"], { recent: true });
		const page = Promise.withResolvers<typeof recent.initialData>();
		recent.reload.mockReturnValueOnce(page.promise);
		const loading = recent.observer.refetch();
		fixture.summaries.mockRejectedValueOnce({ code: "UNAUTHORIZED" });
		await history.queryFn({ signal });
		page.resolve(recent.initialData);
		await loading;
		expect(list.page()).toBeUndefined();
		expect(recent.page()).toBeUndefined();
		expect(recent.reload).toHaveBeenCalledTimes(1);
	});

	it("only hints about a previous preview of this job under the current account", async () => {
		const { detail, signal } = queries();
		const client = fixture.client!;
		const expiresAt = Date.now() + 90_000;
		const ready = {
			id: "job",
			version: 1,
			assets: [
				{
					id: "output",
					contentVersion: "a".repeat(64),
					visibleUntil: new Date(expiresAt + 60_000).toISOString(),
					preview: { url: "private", expiresAt: new Date(expiresAt).toISOString() },
				},
			],
		};
		fixture.read.mockResolvedValue({ id: "job", version: 1, assets: [] });
		client.setQueryData(jobQueryKey("job", "owner-b"), ready);
		await detail.queryFn({ signal });
		client.setQueryData(detail.queryKey, { ...ready, assets: [] });
		await detail.queryFn({ signal });
		client.setQueryData(detail.queryKey, ready);
		await detail.queryFn({ signal });
		expect(fixture.read.mock.calls.map(([input]) => input)).toEqual([
			{ jobId: "job" },
			{ jobId: "job" },
			{ jobId: "job", previews: [{ version: "a".repeat(64), expiresAt }] },
		]);
	});

	it("only reuses a credential for a freshly authorized matching asset and renews on explicit retry", async () => {
		const refetch = vi.fn(async () => detail.queryFn({ signal }));
		fixture.detail.mockReturnValue({ refetch });
		const job = useJob("job");
		const detail = fixture.detail.mock.calls.at(-1)![0];
		const signal = new AbortController().signal;
		const header = { id: "job", status: "FINALIZING", version: 1, productKey: "p" };
		const version = "a".repeat(64);
		const iso = (n: number) => new Date(Date.now() + n * 1000).toISOString();
		const grant = { assetId: "asset", url: "signed", expiresAt: iso(90) };
		const output = { id: "asset", contentVersion: version, visibleUntil: iso(180), preview: null };
		const seed = (expiresAt = grant.expiresAt) =>
			fixture.client!.setQueryData(detail.queryKey, {
				...header,
				assets: [{ ...output, preview: { ...grant, expiresAt }, width: null }],
			});
		seed();
		const next = { ...output, visibleUntil: iso(120), width: 1024 };
		fixture.read.mockResolvedValueOnce({ ...header, assets: [{ ...next }] });
		expect((await detail.queryFn({ signal })).assets).toEqual([{ ...next, preview: grant }]);
		for (const change of [
			{ id: "other" },
			{ contentVersion: "b".repeat(64) },
			{ visibleUntil: iso(60) },
		]) {
			fixture.read.mockResolvedValueOnce({ ...header, assets: [{ ...next, ...change }] });
			expect((await detail.queryFn({ signal })).assets[0].preview).toBeNull();
		}
		fixture.read.mockResolvedValue({ ...header, assets: [] });
		expect((await detail.queryFn({ signal })).assets).toEqual([]);
		await job.refetch();
		expect(fixture.read.mock.calls.at(-1)![0]).toEqual({ jobId: "job" });
		await detail.queryFn({ signal });
		expect(fixture.read.mock.calls.at(-1)![0].previews).toHaveLength(1);
		for (const remaining of [25, -10]) {
			seed(iso(remaining));
			await detail.queryFn({ signal });
			expect(fixture.read.mock.calls.at(-1)![0]).toEqual({ jobId: "job" });
		}
	});
	it("does not request previews or continue settled polling on a text-only job detail", async () => {
		useJob("job", { preview: false });
		const detail = fixture.detail.mock.calls.at(-1)![0];
		expect(detail.queryKey).not.toEqual(jobQueryKey("job", "owner-a"));
		const data = {
			id: "job",
			status: "SUCCEEDED",
			assets: [{ id: "a" }],
			creditsCharged: "1",
			creditsReserved: "1",
			creditsReleased: "0",
		};
		fixture.client!.setQueryData(detail.queryKey, data);
		fixture.read.mockResolvedValueOnce(data);
		await detail.queryFn({ signal: new AbortController().signal });
		expect(fixture.read.mock.calls[0]![0]).toEqual({ jobId: "job", previews: false });
		expect(detail.refetchInterval({ state: { data } })).toBe(false);
		expect(detail.refetchInterval({ state: { data: { ...data, creditsCharged: "0" } } })).toBe(
			2_000,
		);
	});

	it("reuses only an owner-matched accepted input and applies a new decision even at the same version", async () => {
		const { detail, signal } = queries();
		const input = { kind: "image-to-image", sourceAssetId: "ref", prompt: "private" };
		const header = { id: "job", productKey: "p", status: "PROVIDER_RUNNING", version: 2 };
		const snapshot = {
			...header,
			input,
			skuKey: "sku",
			aspectRatio: "1:1",
			inputAssets: [{ id: "ref" }],
			assets: [{ id: "output", contentVersion: "v" }],
		};
		const next = { ...header, inputAssets: [], assets: [], creditsCharged: "5" };
		fixture.client!.setQueryData(jobQueryKey("job", "owner-b"), snapshot);
		fixture.read
			.mockResolvedValueOnce({ ...next })
			.mockResolvedValueOnce({ ...next })
			.mockResolvedValueOnce({ ...next, input: null });
		expect(await detail.queryFn({ signal })).toEqual(next);
		expect(fixture.read.mock.calls[0][0]).toEqual({ jobId: "job" });
		fixture.client!.setQueryData(detail.queryKey, snapshot);
		expect(await detail.queryFn({ signal })).toEqual({
			...next,
			input,
			skuKey: "sku",
			aspectRatio: "1:1",
		});
		expect(fixture.read.mock.calls[1][0]).toMatchObject({ jobId: "job", knownInput: true });
		expect((await detail.queryFn({ signal })).input).toBeNull();
	});
	it("joins a pending detail read and independently fetches stale or invalidated data", async () => {
		const { detail, history, signal } = queries();
		const client = fixture.client!;
		const list = openList(["job"]);
		const snapshot = { ...activeRow("job"), status: "FINALIZING", assets: [] };
		const request = client.fetchQuery({
			queryKey: detail.queryKey,
			queryFn: async () => snapshot,
		});
		await Promise.all([history.queryFn({ signal }), request]);
		expect(list.page()?.items[0]?.status).toBe("FINALIZING");
		expect(fixture.summaries).not.toHaveBeenCalled();
		expect(fixture.read).not.toHaveBeenCalled();
		fixture.summaries.mockResolvedValue({ items: [activeRow("job")] });
		await client.invalidateQueries({ queryKey: detail.queryKey });
		await history.queryFn({ signal });
		client.setQueryData(detail.queryKey, snapshot, {
			updatedAt: Date.now() - history.refetchInterval,
		});
		await history.queryFn({ signal });
		expect(fixture.summaries).toHaveBeenCalledTimes(2);
		expect(fixture.read).not.toHaveBeenCalled();
	});

	it.each([false, true])(
		"subscribes only after an authorized status advertises events (%s)",
		(eventsEnabled) => {
			useJob("job");
			expect(useJobEvents).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
			fixture.detail.mockReturnValue({
				data: { id: "job", status: "PROVIDER_RUNNING", eventsEnabled },
			});
			useJob("job");
			expect(useJobEvents).toHaveBeenLastCalledWith(
				expect.objectContaining({ enabled: eventsEnabled, hasInitialSnapshot: true }),
			);
			fixture.detail.mockReturnValue({
				data: { id: "other", status: "PROVIDER_RUNNING", eventsEnabled: true },
			});
			useJob("job");
			expect(useJobEvents).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
		},
	);
	it("does not poll an absent, unresolved or anonymous identity", () => {
		fixture.loaded = false;
		expect(queries().detail.enabled).toBe(false);
		fixture.loaded = true;
		fixture.user = null;
		expect(queries().detail.enabled).toBe(false);
		fixture.user = { id: "guest", isAnonymous: true };
		expect(queries().detail.enabled).toBe(false);
	});
	it("follows a fresh reservation immediately and reads full authorized detail by the original poll deadline", async () => {
		const { detail, signal } = queries();
		const client = fixture.client!;
		const initial = {
			id: "job",
			version: 0,
			status: "RESERVED",
			firstReadAt: Date.now() + 2_000,
			eventsEnabled: true,
			observedAt: 55,
			input: { prompt: "draft" },
			assets: [],
			inputAssets: [],
		};
		vi.useFakeTimers({ now: initial.firstReadAt - 2_000 });
		try {
			client.setQueryData(detail.queryKey, {
				...initial,
				eventsEnabled: false,
				firstReadAt: Date.now() + 700,
			});
			const polling = client.getQueryCache().find({ queryKey: detail.queryKey })!;
			expect(detail.refetchOnMount(polling)).toBe(false);
			expect(detail.refetchInterval(polling)).toBe(700);
			vi.advanceTimersByTime(700);
			expect(detail.refetchOnMount(polling)).toBe(true);
			initial.firstReadAt = Date.now() + 2_000;
			client.setQueryData(detail.queryKey, initial);
			const cached = client.getQueryCache().find({ queryKey: detail.queryKey })!;
			fixture.detail.mockReturnValue({ data: initial });
			useJob("job");
			expect(useJobEvents).toHaveBeenLastCalledWith(
				expect.objectContaining({ enabled: true, hasInitialSnapshot: true }),
			);
			expect(detail.refetchOnMount(cached)).toBe(false);
			expect(detail.refetchInterval(cached)).toBe(2000);
			vi.advanceTimersByTime(450);
			expect(detail.refetchInterval(cached)).toBe(1550);
			const full = {
				id: "job",
				version: 0,
				observedAt: 54,
				assets: [],
				input: { prompt: "committed" },
			};
			fixture.read.mockResolvedValueOnce(full);
			expect(await detail.queryFn({ signal })).toEqual(full);
			expect(fixture.read).toHaveBeenCalledExactlyOnceWith({ jobId: "job" }, { signal });
			vi.advanceTimersByTime(1550);
			expect(detail.refetchOnMount(cached)).toBe(true);
			client.setQueryData(detail.queryKey, initial);
			await client.invalidateQueries({ queryKey: detail.queryKey, refetchType: "none" });
			expect(detail.refetchOnMount(cached)).toBe(true);
			expect(
				detail.refetchInterval({ state: { ...cached.state, status: "error", error: new Error() } }),
			).toBe(2000);
			expect(
				detail.refetchInterval({
					state: { ...cached.state, status: "error", error: { code: "FORBIDDEN" } },
				}),
			).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});
	it("joins a second open view of a fresh job but always rechecks outputs and remounts", async () => {
		const { detail } = queries();
		const client = fixture.client!;
		const input = { id: "job", status: "PROVIDER_RUNNING", assets: [] };
		const key = detail.queryKey;
		client.setQueryData(key, input);
		const options = { queryKey: key, queryFn: async () => input, staleTime: Infinity };
		const canvas = new QueryObserver(client, options);
		const drawer = new QueryObserver(client, options);
		const stopCanvas = canvas.subscribe(() => {});
		const query = canvas.getCurrentQuery();
		expect(detail.refetchOnMount(query)).toBe(true);
		const stopDrawer = drawer.subscribe(() => {});
		try {
			expect(detail.refetchOnMount(query)).toBe(false);
			client.setQueryData(key, { ...input, assets: [{ id: "result" }] });
			expect(detail.refetchOnMount(query)).toBe(true);
			client.setQueryData(key, input, { updatedAt: Date.now() - 2_000 });
			expect(detail.refetchOnMount(query)).toBe(true);
			client.setQueryData(key, input);
			await client.invalidateQueries({ queryKey: key, refetchType: "none" });
			expect(detail.refetchOnMount(query)).toBe(true);
		} finally {
			stopDrawer();
			stopCanvas();
		}
	});
	it("keeps the independent two-second recovery poll except after an access denial", () => {
		const { detail } = queries();
		for (const code of ["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND"]) {
			expect(detail.refetchInterval({ state: { error: { code } } })).toBe(false);
		}
		expect(detail.refetchInterval({ state: { error: new Error("offline") } })).toBe(2_000);
		expect(
			detail.refetchInterval({ state: { data: { status: "PROVIDER_RUNNING", assets: [] } } }),
		).toBe(2_000);
	});
});

describe("settled job balances", () => {
	const settled = {
		id: "job",
		version: 2,
		assets: [],
		status: "SUCCEEDED",
		creditsReserved: "5",
		creditsCharged: "5",
		creditsReleased: "0",
	};

	it.each(["CREDITS", "IMAGE_PASS", undefined] as const)(
		"refreshes the owner's affected balances on %s settlement",
		async (fundingSource) => {
			const client = fixture.client!;
			const invalidate = vi.spyOn(client, "invalidateQueries");
			fixture.read.mockResolvedValue({ ...settled, fundingSource });
			const key = jobQueryKey("job", "owner-a");
			client.setQueryData(jobQueryKey("job", "owner-b"), { ...settled, fundingSource });
			client.setQueryData(key, { ...settled, fundingSource, creditsCharged: "0" });
			for (let i = 0; i < 2; i++) {
				useJob("job");
				const { queryFn } = fixture.detail.mock.calls.at(-1)![0];
				client.setQueryData(key, await queryFn({ signal: new AbortController().signal }));
			}
			expect(invalidate).toHaveBeenCalledWith({
				queryKey: ["media-credit-account", "owner-a"],
				exact: true,
			});
			expect(invalidate).toHaveBeenCalledTimes(fundingSource === "CREDITS" ? 1 : 2);
			if (fundingSource !== "CREDITS")
				expect(invalidate).toHaveBeenCalledWith({
					queryKey: ["media-image-pass-balance", "owner-a"],
					exact: true,
				});
		},
	);

	it.each([
		{ ...settled, creditsCharged: "0" },
		{ ...settled, status: "PROVIDER_RUNNING" },
		{ ...settled, id: "other" },
	])("ignores unfinished and mismatched reads", async (data) => {
		const invalidate = vi.spyOn(fixture.client!, "invalidateQueries");
		fixture.read.mockResolvedValue(data);
		useJob("job");
		await fixture.detail.mock.calls.at(-1)![0].queryFn({ signal: new AbortController().signal });
		expect(invalidate).not.toHaveBeenCalled();
	});
	it("ignores rejected and aborted settlement reads", async () => {
		const invalidate = vi.spyOn(fixture.client!, "invalidateQueries");
		fixture.read.mockRejectedValueOnce({ code: "FORBIDDEN" }).mockResolvedValueOnce(settled);
		useJob("job");
		const { queryFn } = fixture.detail.mock.calls.at(-1)![0];
		const controller = new AbortController();
		await expect(queryFn({ signal: controller.signal })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		controller.abort();
		await expect(queryFn({ signal: controller.signal })).rejects.toThrow();
		expect(invalidate).not.toHaveBeenCalled();
	});
});

describe("job history page queries", () => {
	it("suspends both reads below the viewport without suspending the open history panel", () => {
		useJobHistory({ recent: true }, false);
		expect(fixture.list.mock.calls.at(-1)?.[0].enabled).toBe(false);
		expect(fixture.poll.mock.calls.at(-1)?.[0].enabled).toBe(false);
		useJobHistory({});
		expect(fixture.list.mock.calls.at(-1)?.[0].enabled).toBe(true);
		expect(fixture.poll.mock.calls.at(-1)?.[0].enabled).toBe(true);
		useJobHistory({ recent: true }, true);
		expect(fixture.list.mock.calls.at(-1)?.[0].enabled).toBe(true);
		expect(fixture.poll.mock.calls.at(-1)?.[0].enabled).toBe(true);
	});

	it("does not retry a denied queue just because it scrolls into view again", async () => {
		const options = jobHistoryQueryOptions({ recent: true }, "owner-a");
		fixture.summaries.mockRejectedValueOnce({ code: "UNAUTHORIZED" });
		await expect(fixture.client!.fetchInfiniteQuery(options)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		useJobHistory({ recent: true }, false);
		useJobHistory({ recent: true }, true);
		expect(fixture.list.mock.calls.at(-1)?.[0].enabled).toBe(false);
		expect(fixture.poll.mock.calls.at(-1)?.[0].enabled).toBe(false);
	});

	it("requests only the current editor queue and keeps the full archive in a different cache", async () => {
		const recent = jobHistoryQueryOptions({ recent: true }, "owner-a");
		expect(recent.queryKey).not.toEqual(jobHistoryQueryOptions({}, "owner-a").queryKey);
		useJobHistory({ recent: true });
		const signal = new AbortController().signal;
		await fixture.list.mock.calls.at(-1)![0].queryFn({ pageParam: undefined, signal });
		expect(fixture.summaries).toHaveBeenCalledExactlyOnceWith({ recent: true }, { signal });
		fixture.loaded = false;
		useJobHistory({ recent: true });
		expect(fixture.list.mock.calls.at(-1)?.[0].enabled).toBe(false);
		expect(fixture.poll.mock.calls.at(-1)?.[0].enabled).toBe(false);
	});

	it("never puts a progress response in the paginated cache", async () => {
		useJobHistory({});
		fixture.summaries.mockResolvedValueOnce({ items: [{ id: "partial" }] });
		await expect(
			fixture.list.mock.calls.at(-1)![0].queryFn({ signal: new AbortController().signal }),
		).rejects.toThrow("Expected an image history page");
	});

	it("does not periodically reload every cached page", () => {
		expect(jobHistoryQueryOptions({})).not.toHaveProperty("refetchInterval");
	});

	it("keeps status filters and owners in separate paginated caches", () => {
		const first = jobHistoryQueryOptions({ status: "active" }, "owner-a");
		const second = jobHistoryQueryOptions({ status: "active" }, "owner-b");
		const completed = jobHistoryQueryOptions({ status: "succeeded" }, "owner-a");
		expect(first.queryKey).not.toEqual(second.queryKey);
		expect(first.queryKey).not.toEqual(completed.queryKey);
		expect(first.initialPageParam).toBeUndefined();
	});

	it.each(["image", undefined] as const)(
		"keeps image history available in its active mode or standalone route: %s",
		(mode) => {
			fixture.mode = mode;
			useJobHistory({});
			expect(fixture.list.mock.calls.at(-1)?.[0].enabled).toBe(true);
			expect(fixture.poll.mock.calls.at(-1)?.[0].enabled).toBe(true);
		},
	);

	it("suspends the mounted recent image queue while video mode is selected", () => {
		fixture.mode = "video";
		useJobHistory({});
		expect(fixture.list.mock.calls.at(-1)?.[0].enabled).toBe(false);
		expect(fixture.poll.mock.calls.at(-1)?.[0].enabled).toBe(false);

		fixture.mode = "image";
		useJobHistory({});
		expect(fixture.list.mock.calls.at(-1)?.[0].enabled).toBe(true);
		expect(fixture.poll.mock.calls.at(-1)?.[0].enabled).toBe(true);
	});

	it("never shows stale lists or polls after a denied read, and stops for settled rows", () => {
		const data = {
			pages: [{ items: [{ ...activeRow("done"), status: "SUCCEEDED", creditsCharged: "5" }] }],
		};
		fixture.list.mockReturnValue({ data, isSuccess: true });
		expect(useJobHistory({}).data).toBe(data);
		expect(fixture.poll.mock.calls.at(-1)?.[0].enabled).toBe(false);
		for (const code of ["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND"]) {
			fixture.list.mockReturnValue({ data, error: { code }, isSuccess: false });
			expect(useJobHistory({}).data).toBeUndefined();
			expect(fixture.poll.mock.calls.at(-1)?.[0].enabled).toBe(false);
		}
	});

	it("suspends targeted polling when the browser page is hidden", () => {
		fixture.visible = false;
		useJobHistory({});
		expect(fixture.poll.mock.calls.at(-1)?.[0].enabled).toBe(false);
	});
});
