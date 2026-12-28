"use client";

import { SessionProvider } from "@auth/components/SessionProvider";
import { useSession } from "@auth/hooks/use-session";
import { SessionContext } from "@auth/lib/session-context";
import { creditAccountOwnerId, creditAccountQueryOptions } from "@media/lib/credit-account-query";
import { DEFAULT_EDITOR_PRODUCT_KEY } from "@media/lib/editor-recovery";
import { isImageEditorPath } from "@media/lib/image-editor-routes";
import { config as authConfig } from "@repo/auth/config";
import { Button } from "@repo/ui/components/button";
import { Logo } from "@repo/ui/components/logo";
import { useIsMobile, useMediaQuery } from "@shared/hooks/use-media-query";
import { useQuery } from "@tanstack/react-query";
import {
	BookOpenIcon,
	CoinsIcon,
	HistoryIcon,
	ImagesIcon,
	SparklesIcon,
	XIcon,
	ShieldUserIcon,
} from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
	type MouseEvent,
	type ReactNode,
	type SyntheticEvent,
	useCallback,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";

import { DeferredHeaderNavigationMenu as HeaderNavigationMenu } from "./DeferredHeaderNavigationMenu";
import { HeaderPurchaseActions } from "./HeaderPurchaseActions";
import { LocalizedStudioPanels } from "./LocalizedStudioPanels";
import {
	resetStudioWorkspace,
	StudioContext,
	studioPanelForPath,
	type StudioPanel,
} from "./studio-context";
import { preloadStudioPanel, studioPanelResourceKind } from "./studio-panel-resources";
import { StudioPanelBoundary } from "./StudioPanelBoundary";
import { StudioSignInLink } from "./StudioSignInLink";
import { StudioToolNavigation } from "./StudioToolNavigation";

import "./studio.css";

const OrganzationSelect = dynamic(() =>
	import("@organizations/components/OrganizationSelect").then((module) => module.OrganzationSelect),
);
const NotificationCenter = dynamic(() =>
	import("../NotificationCenter").then((module) => module.NotificationCenter),
);
const UserMenu = dynamic(() => import("../UserMenu").then((module) => module.UserMenu));
const VideoNavigationLink = dynamic(() =>
	import("../../../video-v1/VideoNavigationLink").then((module) => module.VideoNavigationLink),
);
const RumpelstiltskinNavigationLink = dynamic(() =>
	import("../../../video-effects/components/RumpelstiltskinNavigationLink").then(
		(module) => module.RumpelstiltskinNavigationLink,
	),
);

export function StudioShell({
	children,
	brandName = "EzImageAI",
}: {
	children: ReactNode;
	brandName?: string;
}) {
	const session = useContext(SessionContext);
	const content = <StudioShellContent brandName={brandName}>{children}</StudioShellContent>;
	return session ? content : <SessionProvider>{content}</SessionProvider>;
}

function StudioShellContent({ children, brandName }: { children: ReactNode; brandName: string }) {
	const locale = useLocale();
	const t = useTranslations("studio");
	const common = useTranslations("common.menu");
	const accountMenu = useTranslations("app.menu");
	const { user } = useSession();
	const registered = Boolean(user && user.isAnonymous !== true);
	const pathname = usePathname();
	// Keep the model composer centered during sign-in, with the same account menu as home.
	const showSidebar =
		pathname === "/create" || (registered && pathname !== "/" && pathname !== "/seedance-2-6");
	// The drawer owns these controls at 1200px and below. CSS alone would
	// leave hidden account, notifications and video queries running.
	const desktop = useMediaQuery("(width > 1200px)");
	const mobile = useIsMobile();
	const editing =
		isImageEditorPath(pathname) ||
		pathname === "/magi-2" ||
		pathname === "/happywan" ||
		pathname === "/fashion-show-front-row-ai" ||
		pathname === "/hungry-cat-at-5-am-ai" ||
		pathname === "/seedance-2-6";
	const [panel, setPanel] = useState<StudioPanel | null>(null);
	const [navigationOpen, setNavigationOpen] = useState(false);
	const opener = useRef<HTMLElement | null>(null);
	const closeRef = useRef<HTMLButtonElement>(null);
	const panelRef = useRef<HTMLElement>(null);
	const navigationTrigger = useRef<HTMLButtonElement>(null);
	const panelActive = useRef(false);
	const openPanel = useCallback(
		(next: StudioPanel) => {
			preloadStudioPanel(next, locale);
			if (!panelActive.current)
				opener.current = navigationOpen
					? navigationTrigger.current
					: document.activeElement instanceof HTMLElement
						? document.activeElement
						: null;
			panelActive.current = true;
			setPanel(next);
			setNavigationOpen(false);
		},
		[navigationOpen, locale],
	);
	const closePanel = useCallback(() => {
		setPanel(null);
		panelActive.current = false;
		requestAnimationFrame(
			() => opener.current?.isConnected && opener.current.focus({ preventScroll: true }),
		);
	}, []);
	useEffect(() => {
		if (panel) closeRef.current?.focus({ preventScroll: true });
	}, [panel]);
	useEffect(() => {
		function escape(event: KeyboardEvent) {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			if (panel && !navigationOpen) closePanel();
		}
		document.addEventListener("keydown", escape);
		return () => document.removeEventListener("keydown", escape);
	}, [panel, closePanel, navigationOpen]);
	function intercept(event: MouseEvent<HTMLDivElement>) {
		if (
			event.defaultPrevented ||
			event.button !== 0 ||
			event.metaKey ||
			event.ctrlKey ||
			event.shiftKey ||
			event.altKey
		)
			return;
		const anchor = (event.target as Element).closest("a");
		if (!anchor || anchor.target || anchor.hasAttribute("download")) return;
		if (anchor.closest("[data-studio-menu]")) return;
		const url = new URL(anchor.href, window.location.href);
		if (url.origin !== window.location.origin) return;
		const next = studioPanelForPath(url.pathname);
		if (registered && next && editing && url.searchParams.get("full") !== "true") {
			event.preventDefault();
			openPanel(next);
		} else if (pathname === "/" && url.pathname === "/" && !url.search && !url.hash) {
			event.preventDefault();
			document.getElementById("image-editor")?.scrollIntoView({ behavior: "smooth" });
		}
		setNavigationOpen(false);
	}
	function preloadPanelForIntent(event: SyntheticEvent<HTMLDivElement>) {
		if (!registered || !editing || !(event.target instanceof Element)) return;
		const anchor = event.target.closest("a[href]");
		if (!(anchor instanceof HTMLAnchorElement) || anchor.target || anchor.hasAttribute("download"))
			return;
		const url = new URL(anchor.href, window.location.href);
		if (url.origin !== window.location.origin || url.searchParams.get("full") === "true") return;
		const next = studioPanelForPath(url.pathname);
		if (next) preloadStudioPanel(next, locale);
	}

	useEffect(() => {
		if (!mobile || !panel) return;
		const previousOverflow = document.body.style.overflow;
		document.body.style.overflow = "hidden";
		const region = panelRef.current;
		function containFocus(event: KeyboardEvent) {
			if (event.key !== "Tab" || event.defaultPrevented || !region) return;
			const focusable = Array.from(
				region.querySelectorAll<HTMLElement>(
					'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]',
				),
			).filter((element) => element.getClientRects().length > 0);
			const first = focusable[0],
				last = focusable.at(-1);
			if (event.shiftKey && document.activeElement === first) {
				event.preventDefault();
				last?.focus();
			} else if (!event.shiftKey && document.activeElement === last) {
				event.preventDefault();
				first?.focus();
			}
		}
		document.addEventListener("keydown", containFocus);
		return () => {
			document.body.style.overflow = previousOverflow;
			document.removeEventListener("keydown", containFocus);
		};
	}, [mobile, panel]);
	const sectionHref = (hash: string) =>
		pathname === "/" || pathname === "/create" ? hash : "/" + hash;
	function startFreshCreate(event: MouseEvent<HTMLAnchorElement>) {
		if (
			pathname !== "/create" ||
			event.defaultPrevented ||
			event.button !== 0 ||
			event.metaKey ||
			event.ctrlKey ||
			event.shiftKey ||
			event.altKey
		)
			return;
		event.preventDefault();
		window.history.replaceState(null, "", "/create");
		resetStudioWorkspace(DEFAULT_EDITOR_PRODUCT_KEY);
		setNavigationOpen(false);
	}
	const sidebar = (
		<>
			<div className="studio-sidebar-header">
				<div className="studio-brand-row">
					<Link href="/" aria-label={brandName} prefetch={false}>
						<Logo className="text-white [&_svg]:text-violet-300" label={brandName} />
					</Link>
				</div>
				<Link
					className={pathname === "/create" ? "studio-nav-link is-active" : "studio-nav-link"}
					href="/create"
					prefetch={false}
					onClick={startFreshCreate}
				>
					<SparklesIcon />
					{t("create")}
				</Link>
			</div>
			<nav className="studio-navigation" aria-label={t("navigation")}>
				<StudioToolNavigation sidebar onNavigate={() => setNavigationOpen(false)} />
				{registered && (
					<>
						<p className="studio-nav-label">{t("workspace")}</p>
						{desktop && <VideoNavigationLink onNavigate={() => setNavigationOpen(false)} />}
						<RumpelstiltskinNavigationLink onNavigate={() => setNavigationOpen(false)} />
						<Link className="studio-nav-link" href="/history" prefetch={false}>
							<HistoryIcon />
							{t("history")}
						</Link>
						<Link className="studio-nav-link" href="/assets" prefetch={false}>
							<ImagesIcon />
							{t("assets")}
						</Link>
						<Link className="studio-nav-link" href="/edits" prefetch={false}>
							<ImagesIcon />
							{t("edits")}
						</Link>
					</>
				)}
				<p className="studio-nav-label">{t("discover")}</p>
				<a className="studio-nav-link" href={sectionHref("#how-it-works")}>
					<BookOpenIcon />
					{common("howItWorks")}
				</a>
				<a className="studio-nav-link" href={sectionHref("#pricing")}>
					<CoinsIcon />
					{common("pricing")}
				</a>
				{user?.role === "admin" && (
					<Link className="studio-nav-link" href="/admin" prefetch={false}>
						<ShieldUserIcon />
						{t("admin")}
					</Link>
				)}
			</nav>
			<div className="studio-account">
				{registered ? (
					<>
						{desktop &&
							authConfig.organizations.enable &&
							!authConfig.organizations.hideOrganization && (
								<OrganzationSelect className="mb-3 w-full" />
							)}
						<StudioCredits
							onClick={() => openPanel({ kind: "billing" })}
							onIntent={() => preloadStudioPanel({ kind: "billing" }, locale)}
						/>
						<UserMenu showUserName studio />
					</>
				) : (
					<StudioSignInLink className="studio-signin">
						{common("login")}
						<span aria-hidden>↗</span>
					</StudioSignInLink>
				)}
			</div>
		</>
	);
	return (
		<StudioContext.Provider value={{ openPanel, closePanel }}>
			<div
				className="studio-shell"
				data-studio-shell=""
				data-workspace={showSidebar}
				data-panel-open={Boolean(panel)}
				onClickCapture={intercept}
				onPointerOverCapture={preloadPanelForIntent}
				onFocusCapture={preloadPanelForIntent}
			>
				{showSidebar && (
					<aside className="studio-sidebar" inert={mobile && Boolean(panel)}>
						{sidebar}
					</aside>
				)}
				<div className="studio-main" inert={mobile && Boolean(panel)}>
					<div className="studio-topbar-shell">
						<header className="studio-topbar">
							<div className="studio-header-identity">
								{showSidebar && (
									<span className="studio-workspace-title">
										{pathname.startsWith("/video") ||
										pathname === "/happywan" ||
										pathname === "/fashion-show-front-row-ai" ||
										pathname === "/hungry-cat-at-5-am-ai"
											? accountMenu("video")
											: t("create")}
									</span>
								)}
								<Link
									href="/"
									prefetch={false}
									aria-label={brandName}
									className={showSidebar ? "studio-compact-brand" : undefined}
								>
									<Logo className="studio-header-brand" label={brandName} />
								</Link>
							</div>
							<nav className="studio-toplinks" aria-label={t("pageNavigation")}>
								<StudioToolNavigation />
								<a href={sectionHref("#pricing")}>{common("pricing")}</a>
								{registered && !showSidebar && (
									<Link href="/create" className="studio-create-link" prefetch={false}>
										{t("create")}
									</Link>
								)}
							</nav>
							<div className="studio-header-account">
								<HeaderPurchaseActions registered={registered} />
								{registered ? (
									desktop && (
										<div className="studio-header-user-controls gap-2 flex items-center">
											<div className="studio-header-notifications">
												<NotificationCenter />
											</div>
											{!showSidebar && <UserMenu studio />}
										</div>
									)
								) : (
									<StudioSignInLink className="text-sm text-violet-200">
										{/* Reload the root locale provider when entering account routes. */}
										{common("login")}
									</StudioSignInLink>
								)}
								<HeaderNavigationMenu
									registered={registered}
									admin={user?.role === "admin"}
									pricingHref={sectionHref("#pricing")}
									open={navigationOpen}
									onOpenChange={setNavigationOpen}
									triggerRef={navigationTrigger}
									restoreFocus={!panel}

									account={
										<>
											<UserMenu showUserName studio />
											<NotificationCenter />
										</>
									}
								/>
							</div>
						</header>
					</div>
					{children}
				</div>
				{panel && registered && (
					<aside
						ref={panelRef}
						className="studio-panel"
						role={mobile ? "dialog" : "region"}
						aria-modal={mobile ? true : undefined}
						aria-labelledby="studio-panel-title"
					>
						<header className="studio-panel-header">
							<h2 id="studio-panel-title">{t(`panels.${panel.kind}`)}</h2>
							<button
								ref={closeRef}
								className="studio-icon"
								aria-label={t("closePanel")}
								onClick={closePanel}
							>
								<XIcon />
							</button>
						</header>
						<p className="mb-6 text-xs leading-6 text-muted-foreground">{t("panelHint")}</p>
						{["general", "security", "notifications"].includes(panel.kind) && (
							<nav className="mb-6 gap-2 flex flex-wrap" aria-label={t("panels.general")}>
								{(["general", "security", "notifications"] as const).map((kind) => (
									<Button
										key={kind}
										size="sm"
										variant={panel.kind === kind ? "primary" : "secondary"}
										aria-current={panel.kind === kind ? "page" : undefined}
										onClick={() => openPanel({ kind })}
										onPointerEnter={() => preloadStudioPanel({ kind }, locale)}
										onFocus={() => preloadStudioPanel({ kind }, locale)}
									>
										{t(`panels.${kind}`)}
									</Button>
								))}
							</nav>
						)}
						<StudioPanelBoundary
							key={`${locale}:${studioPanelResourceKind(panel)}`}
							errorLabel={t("error")}
							retryLabel={t("retry")}
						>
							<LocalizedStudioPanels panel={panel} onChange={openPanel} onClose={closePanel} />
						</StudioPanelBoundary>
					</aside>
				)}
			</div>
		</StudioContext.Provider>
	);
}

function StudioCredits({ onClick, onIntent }: { onClick: () => void; onIntent: () => void }) {
	const t = useTranslations("studio");
	const ownerId = creditAccountOwnerId(useSession());
	const account = useQuery(creditAccountQueryOptions(ownerId));
	return (
		<button
			className="studio-credit-link"
			onClick={onClick}
			onPointerEnter={onIntent}
			onFocus={onIntent}
			aria-label={t("credits")}
		>
			<CoinsIcon />
			<span className="!ml-0">
				{ownerId && account.data
					? t("creditBalance", { credits: account.data.spendableCredits })
					: t("credits")}
			</span>
			<span aria-hidden>↗</span>
		</button>
	);
}
