"use client";

import { useCachedJobStage } from "@media/hooks/use-job";
import { scrollToResult } from "@media/hooks/use-result-reveal";
import { ArrowUpIcon, ImageIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";

import dockStyles from "./EditorDock.module.css";

function DockJobStage({ jobId, loading }: { jobId: string; loading: string }) {
	const stage = useCachedJobStage(jobId);
	const stages = useTranslations("media.status.stages");
	return <output>{stage ? stages(stage) : loading}</output>;
}

export function RegisteredEditorDock({ prompt, jobId }: { prompt: string; jobId: string | null }) {
	const t = useTranslations("studio");
	const [visible, setVisible] = useState(false);
	useEffect(() => {
		const editor = document.getElementById("registered-generator");
		if (!editor || typeof IntersectionObserver === "undefined") return;
		const page = editor.closest(".model-page, .studio-home, [data-image-to-image-page]");
		const footer = page?.querySelector(".model-footer, [data-editor-end]");
		const clearRegions = [...(page?.querySelectorAll("[data-editor-dock-clear]") ?? [])];
		const result = jobId && document.getElementById("current-editor-result");
		if (result) clearRegions.push(result);
		const observer = new IntersectionObserver(() => {
			const hasPassedEditor = editor.getBoundingClientRect().bottom < 0;
			const beforeFooter = !footer || footer.getBoundingClientRect().top >= window.innerHeight;
			const reading = clearRegions.some((region) => {
				const rect = region.getBoundingClientRect();
				return rect.bottom > 0 && rect.top < window.innerHeight;
			});
			setVisible(hasPassedEditor && beforeFooter && !reading);
		});
		observer.observe(editor);
		if (footer) observer.observe(footer);
		for (const region of clearRegions) observer.observe(region);
		return () => observer.disconnect();
	}, [jobId]);
	if (!visible) return null;
	function returnToEditor(result: boolean) {
		const element = document.getElementById(result ? "current-editor-result" : "generation-prompt");
		const preview = result && element?.querySelector<HTMLImageElement>("[data-result-preview]");
		const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches
			? "instant"
			: "smooth";
		if (preview && preview.naturalWidth) scrollToResult(preview, behavior);
		else element?.scrollIntoView({ block: "center", behavior });
		if (element instanceof HTMLElement) element.focus({ preventScroll: true });
	}
	return (
		<aside
			className={`studio-dock ${dockStyles.position} ${dockStyles.scrollPanel}`}
			aria-label={t("dock.label")}
			data-viewport-editor-dock=""
			data-test="registered-editor-dock"
		>
			<ImageIcon className="ml-2 size-5 text-violet-300 shrink-0" aria-hidden />
			<button
				type="button"
				className="min-h-11 min-w-0 px-2 text-sm flex-1 truncate rounded-lg text-left"
				onClick={() => returnToEditor(false)}
				aria-label={t("dock.return")}
			>
				{prompt || t("dock.placeholder")}
			</button>
			{jobId && (
				<button
					type="button"
					className="min-h-11 px-3 text-xs text-violet-200 shrink-0 rounded-lg"
					onClick={() => returnToEditor(true)}
					aria-label={t("dock.result")}
				>
					<DockJobStage jobId={jobId} loading={t("loading")} />
				</button>
			)}
			<button
				type="button"
				className="studio-icon bg-primary text-primary-foreground"
				onClick={() => returnToEditor(false)}
				aria-label={t("dock.return")}
			>
				<ArrowUpIcon />
			</button>
		</aside>
	);
}
