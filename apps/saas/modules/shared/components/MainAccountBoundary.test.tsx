import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	getSession: vi.fn(),
	getOrganizationList: vi.fn(),
	listPurchases: vi.fn(),
	organizations: { enable: true, requireOrganization: false },
}));

vi.mock("@auth/lib/server", () => mocks);
vi.mock("@payments/lib/server", () => ({ listPurchases: mocks.listPurchases }));
vi.mock("@repo/auth/config", () => ({
	config: {
		users: { enableOnboarding: true },
		organizations: mocks.organizations,
	},
}));
vi.mock("@repo/payments/config", () => ({ config: { requireActiveSubscription: false } }));
vi.mock("@repo/payments/lib/helper", () => ({ createPurchasesHelper: vi.fn() }));

import { config as paymentsConfig } from "@repo/payments/config";
import { createPurchasesHelper } from "@repo/payments/lib/helper";

import { MainAccountBoundary } from "./MainAccountBoundary";

describe("main account authentication boundary", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.organizations.requireOrganization = false;
		paymentsConfig.requireActiveSubscription = false;
		mocks.getOrganizationList.mockResolvedValue([]);
	});

	it("redirects a signed-out visitor to login", async () => {
		mocks.getSession.mockResolvedValue(null);
		await expect(MainAccountBoundary({ children: null })).rejects.toMatchObject({
			digest: "NEXT_REDIRECT;replace;/login;307;",
		});
		expect(mocks.getOrganizationList).not.toHaveBeenCalled();
		expect(mocks.listPurchases).not.toHaveBeenCalled();
	});

	it("sends trial users to the same guest destination as the parallel registered layout", async () => {
		mocks.getSession.mockResolvedValue({
			user: { id: "guest", isAnonymous: true, onboardingComplete: false },
		});
		await expect(MainAccountBoundary({ children: null })).rejects.toMatchObject({
			digest: "NEXT_REDIRECT;replace;/try;307;",
		});
		expect(mocks.getOrganizationList).not.toHaveBeenCalled();
		expect(mocks.listPurchases).not.toHaveBeenCalled();
	});

	it("preserves registered-user onboarding", async () => {
		mocks.getSession.mockResolvedValue({
			user: { id: "member", isAnonymous: false, onboardingComplete: false },
		});
		await expect(MainAccountBoundary({ children: null })).rejects.toMatchObject({
			digest: "NEXT_REDIRECT;replace;/onboarding;307;",
		});
	});

	it.each([
		{
			path: "/create" as const,
			params: {
				authDraft: "10000000-0000-4000-8000-000000000001",
				resume: "text",
				model: "image-gpt-image-2",
				prompt: "private text",
			},
			expected:
				"/create?authDraft=10000000-0000-4000-8000-000000000001&resume=text&model=image-gpt-image-2",
		},
		{
			path: "/reference-image-editor" as const,
			params: {
				authDraft: "10000000-0000-4000-8000-000000000001",
				resume: "text",
				model: "image-gpt-image-2",
				lang: "de",
				mode: "video",
				prompt: "private",
			},
			expected:
				"/reference-image-editor?authDraft=10000000-0000-4000-8000-000000000001&resume=text&model=image-gpt-image-2",
		},
		{
			path: "/image-to-image" as const,
			params: {
				lang: "fr",
				asset: "asset_123",
				parentJob: "job_123",
				resultVersion: "print",
				redirectTo: "//elsewhere.invalid",
				token: "private",
			},
			expected: "/image-to-image?lang=fr&asset=asset_123&parentJob=job_123&resultVersion=print",
		},
		{
			path: "/" as const,
			params: {
				authDraft: "invalid",
				model: "https://elsewhere.invalid",
				asset: "/private?sig=test",
				lang: ["de", "es"],
			},
			expected: "/",
		},
	])(
		"returns a new user to the requested editor after onboarding",
		async ({ path, params, expected }) => {
			mocks.getSession.mockResolvedValue({
				user: { id: "member", isAnonymous: false, onboardingComplete: false },
			});
			const query = new URLSearchParams({ redirectTo: expected });
			await expect(
				MainAccountBoundary({ children: null, editor: { path, params } }),
			).rejects.toMatchObject({
				digest: `NEXT_REDIRECT;replace;/onboarding?${query};307;`,
			});
		},
	);

	it("renders the account for an onboarded member", async () => {
		mocks.getSession.mockResolvedValue({
			user: { id: "member", isAnonymous: false, onboardingComplete: true },
		});
		await expect(MainAccountBoundary({ children: "account" })).resolves.toBe("account");
		expect(mocks.getOrganizationList).not.toHaveBeenCalled();
	});

	it("still enforces an explicitly required organization", async () => {
		mocks.organizations.requireOrganization = true;
		mocks.getSession.mockResolvedValue({
			user: { id: "member", isAnonymous: false, onboardingComplete: true },
			session: {},
		});
		await expect(MainAccountBoundary({ children: "account" })).rejects.toMatchObject({
			digest: "NEXT_REDIRECT;replace;/new-organization;307;",
		});
		expect(mocks.getOrganizationList).toHaveBeenCalledOnce();
	});

	it("still enforces an explicitly required subscription", async () => {
		paymentsConfig.requireActiveSubscription = true;
		mocks.getSession.mockResolvedValue({
			user: { id: "member", isAnonymous: false, onboardingComplete: true },
			session: {},
		});
		mocks.getOrganizationList.mockResolvedValue([{ id: "organization-1" }]);
		mocks.listPurchases.mockResolvedValue([]);
		vi.mocked(createPurchasesHelper).mockReturnValue({ activePlan: null } as never);
		await expect(MainAccountBoundary({ children: "account" })).rejects.toMatchObject({
			digest: "NEXT_REDIRECT;replace;/choose-plan;307;",
		});
		expect(mocks.listPurchases).toHaveBeenCalledWith("organization-1");
	});
});
