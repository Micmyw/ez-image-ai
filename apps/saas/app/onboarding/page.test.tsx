import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ session: vi.fn(), queryClient: vi.fn() }));
vi.mock("@auth/lib/server", () => ({ getSession: mocks.session }));
vi.mock("@auth/lib/api", () => ({ sessionQueryKey: ["session"] }));
vi.mock("@shared/lib/server", () => ({ getServerQueryClient: mocks.queryClient }));
vi.mock("@auth/components/SessionProvider", () => ({ SessionProvider: vi.fn() }));
vi.mock("@onboarding/components/OnboardingForm", () => ({ OnboardingForm: vi.fn() }));
vi.mock("@shared/components/AuthWrapper", () => ({ AuthWrapper: vi.fn() }));
vi.mock("next-intl/server", () => ({ getTranslations: vi.fn() }));

import OnboardingPage from "./page";

describe("onboarding account boundary", () => {
	beforeEach(() => {
		vi.resetAllMocks();
	});
	it.each([
		[null, "/login"],
		[{ user: { isAnonymous: true, onboardingComplete: false } }, "/try"],
		[{ user: { isAnonymous: false, onboardingComplete: true } }, "/"],
	] as const)("redirects before hydration for %j", async (session, path) => {
		mocks.session.mockResolvedValue(session);
		await expect(OnboardingPage()).rejects.toMatchObject({
			digest: `NEXT_REDIRECT;replace;${path};307;`,
		});
		expect(mocks.queryClient).not.toHaveBeenCalled();
	});
	it("seeds just the current member for the avatar and name form", async () => {
		const session = { user: { id: "new-member", isAnonymous: false, onboardingComplete: false } };
		mocks.session.mockResolvedValue(session);
		const client = new QueryClient();
		mocks.queryClient.mockReturnValue(client);
		await OnboardingPage();
		expect(mocks.session).toHaveBeenCalledOnce();
		expect(client.getQueriesData({})).toEqual([[["session"], session]]);
	});
});
