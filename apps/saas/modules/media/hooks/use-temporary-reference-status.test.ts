import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	useQuery: vi.fn(),
	queryOptions: vi.fn(),
	reviewing: vi.fn(),
}));
vi.mock("./use-job", () => ({ useTrackedJobReference: mocks.reviewing }));
vi.mock("@tanstack/react-query", () => ({ useQuery: mocks.useQuery }));
vi.mock("@shared/lib/orpc-query-utils", () => ({
	orpc: { media: { getTemporaryReferenceStatus: { queryOptions: mocks.queryOptions } } },
}));

import { uploadTemporaryReferenceFile } from "../lib/temporary-reference-upload";
import { useTemporaryReferenceStatus } from "./use-temporary-reference-status";

const reference = {
	assetId: "reference",
	token: "signed-reference",
	expiresAt: new Date(Date.now() + 60000).toISOString(),
};
describe("owner-scoped temporary reference status poll", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.useQuery.mockReturnValue({ data: { status: "PENDING" }, error: null });
		mocks.reviewing.mockImplementation((jobId) =>
			jobId === "checking" || jobId === "ready" || jobId === "blocked" ? jobId : undefined,
		);
		mocks.queryOptions.mockImplementation(({ input }) => ({
			queryKey: ["temporary-reference", input],
			queryFn: vi.fn(),
		}));
	});
	it("binds cached status to the current owner and exact signed reference", () => {
		useTemporaryReferenceStatus({ ownerId: "owner-a", reference, enabled: true });
		const a = mocks.useQuery.mock.calls.at(-1)![0];
		useTemporaryReferenceStatus({ ownerId: "owner-b", reference, enabled: true });
		const b = mocks.useQuery.mock.calls.at(-1)![0];
		expect(a.queryKey).not.toEqual(b.queryKey);
		expect(a.queryKey).toContainEqual({ assetId: reference.assetId, token: reference.token });
		expect(a).toMatchObject({ enabled: true, retry: false, staleTime: 0, gcTime: 0 });
	});
	it("skips only the first status read of the just-uploaded receipt", async () => {
		vi.stubGlobal("fetch", async () =>
			Response.json({ ...reference, assetId: crypto.randomUUID() }),
		);
		try {
			const fresh = await uploadTemporaryReferenceFile(
				new File(["png"], "input.png", { type: "image/png" }),
				new AbortController().signal,
			);
			useTemporaryReferenceStatus({ ownerId: "owner", reference: fresh, enabled: true });
			const options = mocks.useQuery.mock.calls.at(-1)![0];
			expect(options).toMatchObject({
				enabled: true,
				initialData: { status: "PENDING", moderationReason: null },
				staleTime: 1000,
				initialDataUpdatedAt: expect.any(Number),
			});
			expect(options.refetchInterval({ state: { data: options.initialData } })).toBe(1000);
			useTemporaryReferenceStatus({
				ownerId: "owner",
				jobId: "checking",
				reference: fresh,
				enabled: true,
			});
			expect(mocks.reviewing).toHaveBeenLastCalledWith(
				"checking",
				"owner",
				fresh.assetId,
				fresh.expiresAt,
			);
			const paused = mocks.useQuery.mock.lastCall![0];
			expect(paused.enabled).toBe(false);
			expect(paused.refetchInterval({ state: { data: paused.initialData } })).toBe(false);
			const shared = useTemporaryReferenceStatus({
				ownerId: "owner",
				jobId: "ready",
				reference: fresh,
				enabled: true,
			});
			expect(shared).toMatchObject({ readyInJob: true, data: { status: "PENDING" } });
			expect(mocks.useQuery.mock.lastCall![0].enabled).toBe(false);
			mocks.useQuery.mockReturnValueOnce({ data: { status: "APPROVED" }, error: null });
			const rejected = useTemporaryReferenceStatus({
				ownerId: "owner",
				jobId: "blocked",
				reference: fresh,
				enabled: true,
			});
			expect(rejected).toMatchObject({
				readyInJob: false,
				blockedInJob: true,
				data: { status: "REJECTED" },
			});
			expect(mocks.useQuery.mock.lastCall![0].enabled).toBe(false);
			useTemporaryReferenceStatus({
				ownerId: "owner",
				jobId: "blocked",
				reference: { ...fresh },
				enabled: true,
			});
			expect(mocks.useQuery.mock.calls.at(-1)![0]).toMatchObject({
				enabled: true,
				initialData: undefined,
				staleTime: 0,
			});
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it.each(["disabled", "signed-out", "missing"])("does not poll a %s reference", (reason) => {
		useTemporaryReferenceStatus({
			ownerId: reason === "signed-out" ? null : "owner",
			reference: reason === "missing" ? undefined : reference,
			enabled: reason !== "disabled",
		});
		const options = mocks.useQuery.mock.calls.at(-1)![0];
		expect(options.enabled).toBe(false);
		expect(options.refetchInterval({ state: { data: { status: "PENDING" } } })).toBe(false);
	});
});
