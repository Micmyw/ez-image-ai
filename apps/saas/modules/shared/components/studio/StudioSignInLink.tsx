"use client";

import { requestToolDraftSignIn } from "@media/lib/generation-mode-context";
import { imageToolReturnHref, REFERENCE_EDITOR_PATH } from "@media/lib/tool-return-path";
import { usePathname, useSearchParams } from "next/navigation";
import { Suspense, type MouseEvent, type MouseEventHandler, type ReactNode } from "react";

import { FIGURINE_PATH, isFigurinePreset } from "../../../figurine/lib/presets";
import {
	ANIMAL_PATH,
	FRONT_ROW_PATH,
	HUNGRY_CAT_PATH,
	animalChoice,
} from "../../../portrait-trends/lib/paths";
import { isVideoEffectPath } from "../../../video-effects/lib/paths";
import { videoEffectSignInHref } from "../../../video-effects/lib/sign-in";

type Props = { children: ReactNode; className?: string };

function studioSignInHref(
	pathname: string,
	search: Pick<URLSearchParams, "getAll"> = new URLSearchParams(),
) {
	if (pathname === "/happywan") return "/login?redirectTo=%2Fhappywan";
	if (pathname === FRONT_ROW_PATH || pathname === HUNGRY_CAT_PATH)
		return `/login?redirectTo=${encodeURIComponent(pathname)}`;
	if (pathname === ANIMAL_PATH) {
		const looks = search.getAll("look");
		const returnPath = imageToolReturnHref({
			returnPath: ANIMAL_PATH,
			returnLook: animalChoice(looks.length === 1 ? looks[0] : null),
		});
		return `/login?redirectTo=${encodeURIComponent(returnPath)}`;
	}
	if (pathname === REFERENCE_EDITOR_PATH)
		return `/login?redirectTo=${encodeURIComponent(pathname)}`;
	if (pathname === "/magi-2" || pathname === "/seedance-2-6") {
		const [language] = search.getAll("lang");
		const href =
			language && ["de", "es", "fr"].includes(language) ? `${pathname}?lang=${language}` : pathname;
		return `/login?redirectTo=${encodeURIComponent(href)}`;
	}
	if (pathname !== FIGURINE_PATH) return videoEffectSignInHref(pathname, search);
	const languages = search.getAll("lang");
	const looks = search.getAll("look");
	const returnPath = imageToolReturnHref({
		returnPath: FIGURINE_PATH,
		returnLocale: languages.length === 1 ? languages[0] : undefined,
		returnLook: looks.length === 1 && isFigurinePreset(looks[0]) ? looks[0] : undefined,
	});
	return `/login?redirectTo=${encodeURIComponent(returnPath)}`;
}

export function StudioSignInLink({ children, className }: Props) {
	const pathname = usePathname();
	const draftTool =
		pathname === ANIMAL_PATH ||
		pathname === FRONT_ROW_PATH ||
		pathname === HUNGRY_CAT_PATH ||
		pathname === FIGURINE_PATH ||
		pathname === REFERENCE_EDITOR_PATH ||
		pathname === "/seedance-2-6" ||
		pathname === "/magi-2" ||
		pathname === "/happywan";
	const imageEditor = pathname === "/" || pathname === "/create" || pathname === "/image-to-image";
	const onClick = draftTool || imageEditor ? saveToolDraft : undefined;
	const fallback = (
		<a className={className} href={studioSignInHref(pathname)} onClick={onClick}>
			{children}
		</a>
	);
	if (!draftTool && !isVideoEffectPath(pathname)) return fallback;
	return (
		<Suspense fallback={fallback}>
			<ReturnSignInLink className={className} pathname={pathname} onClick={onClick}>
				{children}
			</ReturnSignInLink>
		</Suspense>
	);
}

function saveToolDraft(event: MouseEvent<HTMLAnchorElement>) {
	if (
		event.defaultPrevented ||
		event.button !== 0 ||
		event.altKey ||
		event.ctrlKey ||
		event.metaKey ||
		event.shiftKey
	)
		return;
	if (requestToolDraftSignIn()) event.preventDefault();
}

function ReturnSignInLink({
	pathname,
	children,
	className,
	onClick,
}: Props & { pathname: string; onClick?: MouseEventHandler<HTMLAnchorElement> }) {
	const search = useSearchParams();
	// A document navigation reloads the root locale provider on account routes.
	return (
		<a className={className} href={studioSignInHref(pathname, search)} onClick={onClick}>
			{children}
		</a>
	);
}
