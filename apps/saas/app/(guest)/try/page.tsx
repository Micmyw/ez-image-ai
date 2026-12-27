import { getSession } from "@auth/lib/server";
import { GuestTrialWorkspace } from "@media/components/guest/GuestTrialWorkspace";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import { getTranslations } from "next-intl/server";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";

import { EFFECT_EDITOR_RETURN_COOKIE } from "../../../modules/effects/lib/editor-return";
import { resolvePublishedEffectReturnPath } from "../../../modules/effects/lib/editor-return.server";
import {
	buildFigurinePrompt,
	FIGURINE_PATH,
	parseFigurinePreset,
} from "../../../modules/figurine/lib/presets";
import {
	sanitizeToolReturnPath,
	scopedImageToolPath,
} from "../../../modules/media/lib/tool-return-path";
import { animalPrompt, drawAnimal } from "../../../modules/portrait-trends/lib/animal";
import { ANIMAL_PATH, animalChoice } from "../../../modules/portrait-trends/lib/paths";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export default async function GuestTrialPage({
	searchParams,
}: {
	searchParams: Promise<{ nextPhoto?: string; returnTo?: string | string[] }>;
}) {
	const query = await searchParams;
	const nextPhoto = z.uuid().safeParse(query.nextPhoto);
	const nextPhotoDraftId = nextPhoto.success ? nextPhoto.data : undefined;
	const session = await getSession();
	if (!session) redirect("/login?redirectTo=%2Ftry");
	const registered = !isAnonymousUser(session.user);
	const cookieStore = await cookies();
	const savedReturn = cookieStore.get(EFFECT_EDITOR_RETURN_COOKIE)?.value;
	const savedTool = sanitizeToolReturnPath(savedReturn);
	const savedPath = savedTool && scopedImageToolPath(savedTool);
	const requested =
		savedPath === FIGURINE_PATH || savedPath === ANIMAL_PATH
			? sanitizeToolReturnPath(query.returnTo)
			: null;
	const effectReturn =
		requested && scopedImageToolPath(requested) === savedPath
			? requested
			: (savedTool ?? resolvePublishedEffectReturnPath(savedReturn));
	const look = new URLSearchParams(effectReturn?.split("?")[1]).get("look");
	const animal = animalChoice(look);
	const preset =
		savedPath === ANIMAL_PATH
			? {
					prompt: animalPrompt(animal === "surprise" ? drawAnimal() : animal),
					aspectRatio: "9:16" as const,
				}
			: savedPath === FIGURINE_PATH && effectReturn
				? {
						prompt: buildFigurinePrompt(parseFigurinePreset(look)),
						aspectRatio: "1:1" as const,
					}
				: undefined;
	if (registered && !cookieStore.has("media_guest_link_intent"))
		redirect(
			effectReturn ?? (nextPhotoDraftId ? `/create?authDraft=${nextPhotoDraftId}` : "/create"),
		);
	const t = await getTranslations("effects.editor");
	return (
		<>
			{effectReturn && (
				<div className="px-4 pt-4 sm:px-6 mx-auto max-w-[90rem]">
					<a
						href={effectReturn}
						className="min-h-11 text-sm font-semibold inline-flex items-center underline underline-offset-4"
					>
						{t("returnToEffect")}
					</a>
				</div>
			)}
			<GuestTrialWorkspace
				registered={registered}
				nextPhotoDraftId={registered ? nextPhotoDraftId : undefined}
				effectReturnPath={effectReturn ?? undefined}
				preset={preset}
			/>
		</>
	);
}
