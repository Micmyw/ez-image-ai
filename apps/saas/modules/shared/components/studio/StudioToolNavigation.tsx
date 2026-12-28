"use client";

import { ImageModelIcon } from "@media/components/ImageModelIcon";
import { imageModelHref, useRequestedImageModel } from "@media/hooks/use-model-navigation";
import { DEFAULT_EDITOR_PRODUCT_KEY, isEditorProductKey } from "@media/lib/editor-recovery";
import { imageCatalog } from "@media/lib/image-catalog";
import { Popover, PopoverContent, PopoverTrigger } from "@repo/ui/components/popover";
import {
	BookOpenIcon,
	BlendIcon,
	ChevronDownIcon,
	FileImageIcon,
	ImagesIcon,
	FilmIcon,
	LayoutGridIcon,
	Minimize2Icon,
	SparklesIcon,
} from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { type MouseEvent, useEffect, useState } from "react";

import { toolCover } from "../../../free-tools/catalog";
import { portraitLinkEvents } from "../../../portrait-trends/lib/analytics";
import {
	publicNavigation,
	localizedPublicHref,
	type PublicNavigationGroup,
	type PublicNavigationLink,
} from "./public-navigation";
import { resetStudioWorkspace } from "./studio-context";

const products = imageCatalog.products.filter(
	(product) => isEditorProductKey(product.key) && product.skuMatrix?.cells.length,
);
const navigationIcons = {
	compress: Minimize2Icon,
	blur: BlendIcon,
	convert: FileImageIcon,
	image: ImagesIcon,
	video: FilmIcon,
	examples: LayoutGridIcon,
	book: BookOpenIcon,
	models: SparklesIcon,
};

function CloseOnCompact({ close }: { close: () => void }) {
	useEffect(() => {
		const compact = window.matchMedia("(max-width: 1200px)");
		const check = () => {
			if (compact.matches) close();
		};
		// A resize can remount the header before the change event is delivered.
		check();
		compact.addEventListener("change", check);
		return () => compact.removeEventListener("change", check);
	}, [close]);
	return null;
}

export function StudioToolNavigation({
	sidebar = false,
	drawer = false,
	onNavigate,
}: {
	sidebar?: boolean;
	drawer?: boolean;
	onNavigate?: () => void;
}) {
	const t = useTranslations();
	const locale = useLocale();
	const groups = publicNavigation(locale);
	const groupLabel = (group: PublicNavigationGroup) =>
		"englishLabel" in group ? group.englishLabel : t(group.labelKey);
	const vertical = sidebar || drawer;
	const pathname = usePathname();
	const search = useSearchParams();
	const videoMode = search.get("mode") === "video";
	const lang = search.get("lang");
	const selected = useRequestedImageModel();
	const [menu, setMenu] = useState<PublicNavigationGroup["id"] | null>(null);
	const [prefetchModelHref, setPrefetchModelHref] = useState<string | null>(null);
	const navigate = () => {
		setMenu(null);
		onNavigate?.();
	};
	const navigateToWorkspace = (
		event: MouseEvent<HTMLAnchorElement>,
		href: string,
		productKey: string,
	) => {
		if (
			pathname === href.split("?")[0] &&
			!event.defaultPrevented &&
			event.button === 0 &&
			!event.metaKey &&
			!event.ctrlKey &&
			!event.shiftKey &&
			!event.altKey
		) {
			event.preventDefault();
			window.history.replaceState(null, "", href);
			resetStudioWorkspace(productKey);
		}
		navigate();
	};
	const navigationLink = (link: PublicNavigationLink) => {
		if ("englishLabel" in link && locale !== "en") return null;
		if (
			"catalogProductKey" in link &&
			products.some((product) => product.key === link.catalogProductKey)
		)
			return null;
		const Icon = navigationIcons[link.icon];
		const preview = locale === "en" && "preview" in link ? link.preview : null;
		const portrait = portraitLinkEvents(
			link.href,
			drawer ? "mobile_menu" : sidebar ? "sidebar" : "desktop_menu",
		);
		const active =
			link.href === "/create?mode=video"
				? pathname === "/create" && videoMode
				: link.href === "/create"
					? pathname === link.href && !selected && !videoMode
					: pathname === link.href || pathname.startsWith(`${link.href}/`);
		return (
			<Link
				key={link.href}
				href={"localized" in link ? localizedPublicHref(link.href, lang) : link.href}
				prefetch={false}
				onAuxClick={portrait?.onAuxClick}
				onNavigate={portrait?.onNavigate}
				onClick={(event) => {
					portrait?.onClick(event);
					if (link.href === "/create")
						navigateToWorkspace(event, link.href, DEFAULT_EDITOR_PRODUCT_KEY);
					else navigate();
				}}
				className={vertical ? "studio-nav-link" : "studio-menu-entry"}
				aria-current={active ? "page" : undefined}
			>
				{preview && !sidebar ? (
					<img alt="" src={toolCover(preview)} width={36} height={36} loading="lazy" />
				) : (
					<Icon aria-hidden />
				)}
				<span>
					<strong>{"englishLabel" in link ? link.englishLabel : t(link.labelKey)}</strong>
					{!vertical && "englishDescription" in link && <small>{link.englishDescription}</small>}
					{!vertical && !preview && "descriptionKey" in link && (
						<small>{t(link.descriptionKey)}</small>
					)}
				</span>
			</Link>
		);
	};
	const modelLinks = () =>
		products.map((product) => {
			const href = localizedPublicHref(imageModelHref(product.key), lang);
			return (
				<Link
					key={product.key}
					href={href}
					prefetch={prefetchModelHref === href && pathname !== href.split("?")[0] ? null : false}
					onMouseEnter={() => setPrefetchModelHref(href)}
					onFocus={() => setPrefetchModelHref(href)}
					onClick={(event) => navigateToWorkspace(event, href, product.key)}
					className={
						vertical
							? `studio-nav-link${selected === product.key ? " is-active" : ""}`
							: "studio-menu-entry"
					}
					aria-current={selected === product.key ? "page" : undefined}
				>
					<span className={vertical ? "studio-nav-model-icon" : "studio-menu-model-icon"}>
						<ImageModelIcon productKey={product.key} size={vertical ? 18 : 24} />
					</span>
					<span>
						<strong>{t(`media.create.products.${product.key}.label`)}</strong>
						{!vertical && <small>{t(`media.create.products.${product.key}.description`)}</small>}
					</span>
				</Link>
			);
		});
	const groupContent = (group: PublicNavigationGroup) =>
		locale === "en" && group.id === "image" ? (
			<div className="studio-image-categories">
				{(["Create & edit", "Photo effects", "Wallpapers"] as const).map((label) => (
					<div key={label}>
						<p className="studio-category-name">{label}</p>
						{group.links.filter((link) => link.category === label).map(navigationLink)}
					</div>
				))}
			</div>
		) : (
			<>
				{group.id === "free" && (
					<p className="studio-category-name">In your browser · No sign-in</p>
				)}
				{group.id === "models" && (
					<div className={vertical ? undefined : "studio-model-grid"}>
						{products.length ? (
							modelLinks()
						) : (
							<output className="studio-menu-status">{t("studio.tools.unavailable")}</output>
						)}
					</div>
				)}
				{group.links.map(navigationLink)}
			</>
		);
	if (drawer)
		return groups.map((group) => (
			<details className="studio-drawer-group" key={group.id} data-navigation-group={group.id}>
				<summary>
					{groupLabel(group)} <ChevronDownIcon aria-hidden />
				</summary>
				<div className="studio-drawer-links">{groupContent(group)}</div>
			</details>
		));
	if (sidebar)
		return (
			<div className="studio-tool-sidebar">
				{groups.map((group) => (
					<section key={group.id} data-navigation-group={group.id}>
						<p className="studio-nav-label">{groupLabel(group)}</p>
						{groupContent(group)}
					</section>
				))}
			</div>
		);
	return groups.map((group) => (
		<Popover
			key={group.id}
			open={menu === group.id}
			onOpenChange={(open) => setMenu(open ? group.id : null)}
		>
			<PopoverTrigger
				render={
					<button
						type="button"
						className="studio-menu-trigger"
						data-test={`studio-${group.id}-menu`}
					>
						{groupLabel(group)}
						<ChevronDownIcon aria-hidden />
					</button>
				}
			/>
			<PopoverContent
				align="start"
				sideOffset={12}
				positionerClassName="z-[70]"
				className={`studio-theme studio-navigation-popover ${group.id === "models" ? "studio-model-popover" : ""}`}
				aria-label={groupLabel(group)}
			>
				{menu === group.id && (
					<>
						<CloseOnCompact close={() => setMenu(null)} />
						{groupContent(group)}
					</>
				)}
			</PopoverContent>
		</Popover>
	));
}
