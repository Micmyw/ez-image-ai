"use client";

import { ArrowUpRightIcon } from "lucide-react";

import {
	useLandingPromptSelection,
	usePromptEditorReady,
} from "../lib/use-landing-prompt-selection";

export function TextToImageExamples({
	title,
	description,
	action,
	examples,
}: {
	title: string;
	description: string;
	action: string;
	examples: { src: string; title: string; alt: string; prompt: string }[];
}) {
	const ready = usePromptEditorReady();
	const apply = useLandingPromptSelection();
	return (
		<section
			id="examples"
			aria-labelledby="examples-title"
			data-editor-dock-clear=""
			className="scroll-mt-20 py-12 text-white sm:py-16 container"
		>
			<h2 id="examples-title" className="text-3xl font-semibold tracking-tight sm:text-4xl">
				{title}
			</h2>
			<p className="mt-3 max-w-2xl text-sm leading-6 text-slate-300 sm:text-base">{description}</p>
			<div className="mt-7 gap-5 pb-3 md:grid-flow-row md:grid-cols-[1fr_1.4fr_1fr] md:overflow-visible grid snap-x snap-mandatory auto-cols-[min(84%,22rem)] grid-flow-col overflow-x-auto">
				{examples.map((example) => (
					<button
						key={example.src}
						type="button"
						disabled={!ready}
						aria-label={`${action} — ${example.title}`}
						onClick={() => apply(example.prompt)}
						className="group min-w-0 focus-visible:outline-violet-300 flex snap-start flex-col items-start rounded-xl text-left focus-visible:outline-2 focus-visible:-outline-offset-2 enabled:cursor-pointer"
					>
						<span className="h-64 bg-white/5 md:h-[clamp(15rem,25vw,23rem)] block w-full overflow-hidden rounded-xl">
							<img
								src={example.src}
								alt={example.alt}
								loading="lazy"
								decoding="async"
								className="size-full object-cover motion-safe:transition-transform motion-safe:duration-500 motion-safe:group-hover:scale-105"
							/>
						</span>
						<span className="mt-4 text-lg font-semibold">{example.title}</span>
						<span className="mt-2 mb-4 text-sm leading-6 text-slate-300">{example.prompt}</span>
						<span className="gap-2 text-sm font-semibold text-violet-200 group-hover:text-white mt-auto inline-flex items-center">
							{action}
							<ArrowUpRightIcon className="size-4" aria-hidden="true" />
						</span>
					</button>
				))}
			</div>
		</section>
	);
}
