import { beforeEach, describe, expect, it, vi } from "vitest";

const authServer = vi.hoisted(() => ({
	getSession: vi.fn(),
	getOrganizationList: vi.fn(),
}));
const navigation = vi.hoisted(() => ({ redirect: vi.fn() }));

vi.mock("@auth/components/SessionProvider", () => ({ SessionProvider: vi.fn() }));
vi.mock("@auth/lib/api", () => ({ sessionQueryKey: ["session"] }));
vi.mock("@auth/lib/server", () => authServer);
vi.mock("@organizations/components/ActiveOrganizationProvider", () => ({
	ActiveOrganizationProvider: vi.fn(),
}));
vi.mock("@organizations/lib/api", () => ({ organizationListQueryKey: ["organizations"] }));
vi.mock("@payments/lib/server", () => ({ listPurchases: vi.fn() }));
vi.mock("@repo/auth/config", () => ({ config: { organizations: { enable: true } } }));
vi.mock("@repo/payments/config", () => ({ config: { billingAttachedTo: "user" } }));
vi.mock("@shared/components/ConfirmationAlertProvider", () => ({
	ConfirmationAlertProvider: vi.fn(),
}));
vi.mock("@shared/lib/orpc-query-utils", () => ({
	orpc: { payments: { listPurchases: { queryKey: vi.fn(() => ["purchases"]) } } },
}));
vi.mock("@shared/lib/server", () => ({
	getServerQueryClient: vi.fn(() => ({ prefetchQuery: vi.fn() })),
}));
vi.mock("@tanstack/react-query", () => ({
	dehydrate: vi.fn(),
	HydrationBoundary: vi.fn(),
}));
vi.mock("next/navigation", () => navigation);

import { MainAccountBoundary } from "@shared/components/MainAccountBoundary";
import { RegisteredWorkspaceBoundary } from "@shared/components/RegisteredWorkspaceBoundary";

import ImageLibraryLayout from "../(image-library)/layout";
import AuthenticatedLayout from "./layout";

describe("authenticated layout anonymous boundary", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		navigation.redirect.mockImplementation((destination: string) => {
			throw new Error(`REDIRECT:${destination}`);
		});
	});

	it("keeps registration and account gates around the image library with editor data", () => {
		const library = ImageLibraryLayout({ children: null });
		expect(library.type).toBe(MainAccountBoundary);
		expect(library.props.children.type).toBe(RegisteredWorkspaceBoundary);
		expect(library.props.children.props.imageEditor).toBe(true);
	});
	it("redirects an anonymous Better Auth session to the guest trial surface", async () => {
		authServer.getSession.mockResolvedValue({
			user: { id: "guest", isAnonymous: true },
			session: { id: "guest-session", userId: "guest" },
		});

		const boundary = AuthenticatedLayout({ children: null });
		expect(boundary.type).toBe(RegisteredWorkspaceBoundary);
		await expect(RegisteredWorkspaceBoundary({ children: null })).rejects.toThrow("REDIRECT:/try");
		expect(navigation.redirect).toHaveBeenCalledWith("/try");
	});
});
