import { getUnifiedMessagesForLocale } from "@repo/i18n";
import { QueryClient } from "@tanstack/react-query";
import { NextIntlClientProvider, useMessages, useTranslations } from "next-intl";
import type { PropsWithChildren } from "react";
import { renderToReadableStream } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DeferredRegisteredWorkspaceProviders } from "./DeferredRegisteredWorkspaceProviders";

const mocks = vi.hoisted(() => ({
	getSession: vi.fn(),
	getEditorAccount: vi.fn(),
	getMessages: vi.fn(),
	getServerQueryClient: vi.fn(),
	messages: vi.fn(),
	getOrganizationList: vi.fn(),
	listPurchases: vi.fn(),
	organizations: { enable: false },
	payments: { billingAttachedTo: "organization" },
}));

vi.mock("@auth/lib/api", () => ({ sessionQueryKey: ["session"] }));
vi.mock("@auth/lib/server", () => ({
	getSession: mocks.getSession,
	getOrganizationList: mocks.getOrganizationList,
}));
vi.mock("@media/lib/editor-account.server", () => ({ getEditorAccount: mocks.getEditorAccount }));
vi.mock("@organizations/lib/api", () => ({ organizationListQueryKey: ["organizations"] }));
vi.mock("@payments/lib/server", () => ({ listPurchases: mocks.listPurchases }));
vi.mock("@repo/auth/config", () => ({ config: { organizations: mocks.organizations } }));
vi.mock("@repo/payments/config", () => ({ config: mocks.payments }));
vi.mock("@shared/lib/orpc-query-utils", () => ({
	orpc: {
		notifications: { unreadCount: { queryKey: () => ["unread"] } },
		payments: { listPurchases: { queryKey: () => ["purchases"] } },
	},
}));
vi.mock("@shared/lib/server", () => ({ getServerQueryClient: mocks.getServerQueryClient }));
vi.mock("next-intl/server", () => ({ getMessages: mocks.getMessages }));
vi.mock("next/dynamic", async () => ({
	default: (await import("next/dist/shared/lib/app-dynamic")).default,
}));
vi.mock("@auth/components/SessionProvider", () => ({
	SessionProvider: ({ children }: PropsWithChildren) => children,
}));
vi.mock("@organizations/components/ActiveOrganizationProvider", () => ({
	ActiveOrganizationProvider: ({ children }: PropsWithChildren) => children,
}));
vi.mock("./ConfirmationAlertProvider", () => ({
	ConfirmationAlertProvider: ({ children }: PropsWithChildren) => children,
}));

import { RegisteredWorkspaceBoundary } from "./RegisteredWorkspaceBoundary";
import { RegisteredWorkspaceProviders } from "./RegisteredWorkspaceProviders";

function PrivateMediaProbe() {
	mocks.messages(useMessages());
	const assets = useTranslations("media.assets");
	const edits = useTranslations("media.edits");
	const history = useTranslations("media.history");
	const preparation = useTranslations("media.create.preparation");
	const imagePass = useTranslations("imagePass");
	const settings = useTranslations("settings.account.changeName");
	const support = useTranslations("support");
	const organizations = useTranslations("organizations.createForm");
	return (
		<p>
			{assets("subtitle")} {edits("subtitle")} {history("subtitle")} {preparation("copying")}{" "}
			{imagePass("returnPending")} {settings("title")} {support("title")} {organizations("title")}
		</p>
	);
}

describe("registered workspace private media messages", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.organizations.enable = false;
		mocks.payments.billingAttachedTo = "organization";
		mocks.getServerQueryClient.mockImplementation(() => new QueryClient());
	});

	it("skips the desktop sidebar on the signed-in homepage", async () => {
		mocks.getSession.mockResolvedValue({ user: { id: "member", isAnonymous: false } });
		mocks.getMessages.mockResolvedValue(await getUnifiedMessagesForLocale("en"));
		mocks.getEditorAccount.mockResolvedValue({ account: {}, needsLoginBonus: false });
		await RegisteredWorkspaceBoundary({
			children: "Homepage",
			imageEditor: true,
			withSidebar: false,
		});
		expect(mocks.getEditorAccount).toHaveBeenCalledExactlyOnceWith(false);
	});
	it("starts independent account reads together after authentication", async () => {
		mocks.organizations.enable = true;
		mocks.payments.billingAttachedTo = "user";
		mocks.getSession.mockResolvedValue({ user: { id: "member", isAnonymous: false } });
		mocks.getMessages.mockResolvedValue(await getUnifiedMessagesForLocale("en"));
		let finishOrganizations!: (value: unknown[]) => void;
		mocks.getOrganizationList.mockReturnValueOnce(
			new Promise((resolve) => {
				finishOrganizations = resolve;
			}),
		);
		mocks.listPurchases.mockResolvedValue([]);
		const boundary = RegisteredWorkspaceBoundary({ children: "Workspace" });
		try {
			await vi.waitFor(() => {
				expect(mocks.getOrganizationList).toHaveBeenCalledOnce();
				expect(mocks.listPurchases).toHaveBeenCalledOnce();
				expect(mocks.getMessages).toHaveBeenCalledOnce();
			});
		} finally {
			finishOrganizations([]);
			await boundary;
		}
	});

	it.each([
		{ hasPurchases: true, hasJobs: false },
		{ hasPurchases: false, hasJobs: true },
		{ hasPurchases: false, hasJobs: undefined },
	])(
		"hydrates counters and only proven empty owner lists for %j",
		async ({ hasPurchases, hasJobs }) => {
			mocks.payments.billingAttachedTo = "user";
			mocks.getSession.mockResolvedValue({ user: { id: "member", isAnonymous: false } });
			mocks.getMessages.mockResolvedValue(await getUnifiedMessagesForLocale("en"));
			mocks.getEditorAccount.mockResolvedValue({
				account: {},
				needsLoginBonus: true,
				navigation: { unread: 3, hasPurchases, hasJobs },
				videoAvailability: { available: hasPurchases },
			});
			const client = new QueryClient();
			mocks.getServerQueryClient.mockReturnValue(client);
			await RegisteredWorkspaceBoundary({ children: "Editor", imageEditor: true });
			expect(client.getQueryData(["unread"])).toEqual({ count: 3 });
			expect(client.getQueryData(["video-v1", "availability", "member"])).toEqual({
				available: hasPurchases,
			});
			expect(client.getQueryData(["video-v1", "availability", "other"])).toBeUndefined();
			expect(client.getQueryData(["purchases"])).toEqual(hasPurchases ? undefined : []);
			expect(client.getQueryData(["media-jobs", { recent: true }, "member"])).toEqual(
				hasJobs === false
					? { pages: [{ items: [], nextCursor: null }], pageParams: [undefined] }
					: undefined,
			);
			expect(client.getQueryData(["media-jobs", { recent: true }, "other"])).toBeUndefined();
			expect(client.getQueryData(["media-jobs", {}, "member"])).toBeUndefined();
			expect(client.getQueryData(["media-credit-account", "member"])).toBeUndefined();
			expect(mocks.listPurchases).not.toHaveBeenCalled();
		},
	);
	it.each([true, false])(
		"hydrates one owner balance only when no sign-in grant is pending (%s)",
		async (needsLoginBonus) => {
			mocks.organizations.enable = true;
			mocks.payments.billingAttachedTo = "user";
			mocks.getSession.mockResolvedValue({ user: { id: "member", isAnonymous: false } });
			mocks.getMessages.mockResolvedValue(await getUnifiedMessagesForLocale("en"));
			const account = { spendableCredits: "8", imagePass: { available: 0 } };
			mocks.getEditorAccount.mockResolvedValue({ account, needsLoginBonus });
			const client = new QueryClient();
			mocks.getServerQueryClient.mockReturnValue(client);
			await RegisteredWorkspaceBoundary({ children: "Editor", imageEditor: true });
			expect(mocks.getEditorAccount).toHaveBeenCalledExactlyOnceWith(true);
			expect(mocks.getOrganizationList).not.toHaveBeenCalled();
			expect(mocks.listPurchases).not.toHaveBeenCalled();
			expect(client.getQueryData(["media-credit-account", "member"])).toEqual(
				needsLoginBonus ? undefined : account,
			);
			expect(client.getQueryData(["media-credit-account", "other"])).toBeUndefined();
			expect(
				JSON.stringify(
					client
						.getQueryCache()
						.getAll()
						.map((q) => q.state.data),
				),
			).not.toContain("needsLoginBonus");
		},
	);

	it.each(["en", "de", "es", "fr"] as const)(
		"restores complete %s media while retaining the parent message namespaces",
		async (locale) => {
			const full = await getUnifiedMessagesForLocale(locale);
			const publicMessages = {
				common: full.common,
				parentOnly: { label: "Inherited application copy" },
				media: { history: { title: full.media.history.title } },
				imagePass: { buy: full.imagePass.buy },
			};
			const onError = vi.fn();
			const stream = await renderToReadableStream(
				<NextIntlClientProvider
					locale={locale}
					messages={publicMessages}
					timeZone="UTC"
					onError={onError}
				>
					<RegisteredWorkspaceProviders
						mediaMessages={full.media}
						imagePassMessages={full.imagePass}
						checkoutReturnMessages={full.checkoutReturn}
						creditPackCheckoutReturnMessages={full.creditPackCheckoutReturn}
						settingsMessages={full.settings}
						supportMessages={full.support}
						organizationMessages={full.organizations}
					>
						<PrivateMediaProbe />
					</RegisteredWorkspaceProviders>
				</NextIntlClientProvider>,
			);
			const markup = await new Response(stream).text();
			expect(mocks.messages).toHaveBeenLastCalledWith({
				...publicMessages,
				media: full.media,
				imagePass: full.imagePass,
				checkoutReturn: full.checkoutReturn,
				creditPackCheckoutReturn: full.creditPackCheckoutReturn,
				settings: full.settings,
				support: full.support,
				organizations: full.organizations,
			});
			expect(markup).toContain(full.media.assets.subtitle);
			expect(markup).toContain(full.settings.account.changeName.title);
			expect(markup).toContain(full.support.title);
			expect(markup).toContain(full.organizations.createForm.title);
			expect(onError).not.toHaveBeenCalled();
		},
	);

	it("loads and passes full media only after the registered session check", async () => {
		const full = await getUnifiedMessagesForLocale("en");
		mocks.getSession.mockResolvedValue({ user: { id: "member", isAnonymous: false } });
		mocks.getMessages.mockResolvedValue(full);
		const result = await RegisteredWorkspaceBoundary({ children: "Workspace content" });
		expect(mocks.getMessages).toHaveBeenCalledOnce();
		expect(result.props.children.type).toBe(DeferredRegisteredWorkspaceProviders);
		expect(result.props.children.props).toEqual({
			mediaMessages: full.media,
			imagePassMessages: full.imagePass,
			checkoutReturnMessages: full.checkoutReturn,
			creditPackCheckoutReturnMessages: full.creditPackCheckoutReturn,
			settingsMessages: full.settings,
			supportMessages: full.support,
			organizationMessages: full.organizations,
			children: "Workspace content",
		});
	});

	it.each([
		[null, "/login"],
		[{ user: { id: "guest", isAnonymous: true } }, "/try"],
	])("never fetches private messages for a nonregistered session (%j)", async (session, path) => {
		mocks.getSession.mockResolvedValue(session);
		await expect(
			RegisteredWorkspaceBoundary({ children: "Private workspace", imageEditor: true }),
		).rejects.toMatchObject({
			digest: `NEXT_REDIRECT;replace;${path};307;`,
		});
		expect(mocks.getEditorAccount).not.toHaveBeenCalled();
		expect(mocks.getMessages).not.toHaveBeenCalled();
		expect(mocks.getServerQueryClient).not.toHaveBeenCalled();
	});
});
