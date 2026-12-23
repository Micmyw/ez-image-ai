import { config } from "@config";
import type { CreatePageFilters } from "@media/components/editor/RegisteredEditor";
import { ToolPromptProvider } from "@media/lib/tool-prompt-context";
import { FeedbackRewardEntry } from "@shared/components/FeedbackRewardEntry";
import { ImageStudioShell } from "@shared/components/ImageEditorSession";
import { getBaseUrl } from "@shared/lib/base-url";
import { ArrowUpRightIcon, ChevronDownIcon } from "lucide-react";
import { getTranslations } from "next-intl/server";
import Link from "next/link";
import { Suspense } from "react";

import { ImageToolWorkspace } from "../../../modules/image-tools/components/ImageToolWorkspace";
import { ImageToImageExamples } from "../../../modules/landing/components/ImageToImageExamples";
import { referenceExamples } from "../../../modules/landing/components/reference-example-prompts";
import { ReferenceGuide } from "../../../modules/landing/components/ReferenceGuide";
import { referencePrompts } from "../../../modules/landing/lib/reference-prompt";
import { PublicFooterLinks } from "../../../modules/public-content/components/PublicFooterLinks";
import type { PublicMetadataProps } from "../../../modules/public-content/lib/indexing";
import { createPublicPageMetadata } from "../../../modules/public-content/lib/metadata";

import "../../../modules/landing/components/image-to-image.css";
import "../../../modules/landing/components/reference-editor.css";

const path = "/reference-image-editor";
const title = "AI Image Editor with a Reference Image";
const description =
	"Edit one photo using another as a reference. Choose the style, background or lighting to borrow, then fine-tune the two-image prompt. Try a sample pair first.";
const exampleGuides = {
	style:
		"Pair a sharp photo with a watercolor. Check the subject’s outline against the original and the paper grain against the painting.",
	background:
		"Pair a product shot with an empty tabletop at a similar angle. Check where the base meets the surface and whether the shadow touches it.",
	portrait:
		"Pair a portrait with a backlit scene. Check the light along the hair and the direction of the shadows on the face.",
};
const questions = [
	[
		"How do I edit one image using another as a reference?",
		"Put the photo you want to change in Main photo and the picture you want to borrow from in Reference. You can select both files together. Check their order, choose a mode and review the prompt. Sign in if needed, then start the edit once both photos pass their safety checks.",
	],
	[
		"Why did objects from the reference appear in my photo?",
		"A busy reference can introduce extra details. For a texture, crop the second picture to a patch that shows the brushwork. For a background, use an empty scene. Name anything to leave out, such as “Leave out the vase and keep the table clear.”",
	],
	[
		"Does the AI see both images?",
		"Yes. The editor sends both images in order with the prompt. The color swatches give you a quick preview of the reference palette. The model also sees details such as texture, edges and the direction of light.",
	],
	[
		"How can I change the background and keep my subject?",
		"Choose Background. The prompt asks the AI to keep the subject of image 1 and place it in the setting of image 2. For a product shot, check edges, reflections and lettering in the result. Exact details can vary.",
	],
	[
		"Can I change the automatic prompt?",
		"Yes. Add a detail such as “Keep the lettering on the bottle sharp.” Switch to Lighting to borrow the highlights and shadows while keeping the original scene. Your extra instructions stay in the prompt.",
	],
	[
		"What happens to my photos when I sign in?",
		"The editor saves your draft in this browser for the sign-in step. After sign-in, both images upload privately for safety checks. You can replace either photo before generating.",
	],
	[
		"How much does a two-image edit cost?",
		"Choosing photos and editing the prompt use no credits. Two-image edits require sign-in. The editor shows the cost for the selected model and output size before you generate.",
	],
] as const;

export async function generateMetadata({ searchParams }: PublicMetadataProps) {
	return createPublicPageMetadata({
		path,
		title,
		description,
		brandName: "EzImageAI",
		index: true,
		searchParams: await searchParams,
	});
}

export default async function ReferenceImageEditor({
	searchParams = Promise.resolve({}),
}: {
	searchParams?: Promise<CreatePageFilters>;
}) {
	const t = await getTranslations({ locale: "en", namespace: "imageToImage" });
	const url = new URL(path, getBaseUrl()).href;
	const schema = {
		"@context": "https://schema.org",
		"@graph": [
			{ "@type": "WebPage", name: title, url, description, inLanguage: "en" },
			{
				"@type": "BreadcrumbList",
				itemListElement: [
					{
						"@type": "ListItem",
						position: 1,
						name: "EzImageAI",
						item: new URL("/", getBaseUrl()).href,
					},
					{ "@type": "ListItem", position: 2, name: title, item: url },
				],
			},
		],
	};
	return (
		<ImageStudioShell brandName="EzImageAI">
			<script
				type="application/ld+json"
				dangerouslySetInnerHTML={{ __html: JSON.stringify(schema).replaceAll("<", "\\u003c") }}
			/>
			<main lang="en" className="studio-home" data-image-to-image-page="" data-reference-editor="">
				<section className="studio-hero scroll-mt-16" id="image-editor">
					<div className="container">
						<div className="ref-intro">
							<h1 className="studio-title">
								AI Image Editor with a <em>Reference Image</em>
							</h1>
							<p>
								Keep the subject of photo 1. Borrow the style, background or lighting of image 2.
							</p>
						</div>
						<div className="ref-workbench">
							<div className="ref-workspace">
								<ToolPromptProvider
									initialPrompt={referencePrompts.style}
									rasterOnly
									requireReference
									returnPath={path}
								>
									<Suspense fallback={<p className="p-6 text-slate-300">Loading your editor…</p>}>
										<ImageToolWorkspace
											searchParams={searchParams}
											onboardingPath={path}
											preferExplicitBrowserDraft
										/>
									</Suspense>
								</ToolPromptProvider>
								<p className="ref-safety">
									Only use photos you have permission to edit. No adult or NSFW content.
								</p>
								<Link prefetch={false} href="/image-to-image" className="ref-single-link">
									Have one photo? Edit it with a prompt
									<ArrowUpRightIcon size={16} aria-hidden="true" />
								</Link>
								<FeedbackRewardEntry supportEmail={config.supportEmail} />
							</div>
							<ImageToImageExamples
								referenceEditor
								items={(["style", "background", "portrait"] as const).map((key) => ({
									key,
									label: t(`examples.${key}.label`),
									title: t(`useCases.${key}.title`),
									body: exampleGuides[key],
									prompt: referenceExamples[key].prompt,
									beforeAlt: t(`examples.${key}.beforeAlt`),
									afterAlt: t(`examples.${key}.afterAlt`),
								}))}
								labels={{
									title: "Reference image editing examples",
									intro: "Compare three edits with the original photos.",
									choose: "Choose an example",
									before: "Main photo",
									after: "Illustration",
									compare: "Compare",
									drag: "Drag to compare",
									prompt: "View example prompt",
									usePrompt: "Apply example prompt",
									promptAdded: "Prompt applied",
									ownImage: "Keep your photos and switch the prompt.",
									note: "Illustrations show the editing goal. Applying a prompt keeps your photos and any notes you added.",
								}}
							/>
						</div>
					</div>
				</section>
				<ReferenceGuide />
				<section
					className="image-edit-faq container"
					data-editor-end=""
					aria-labelledby="reference-faq"
				>
					<h2 className="image-edit-faq-title" id="reference-faq">
						Working with a <em>reference image</em>
					</h2>
					<div className="image-edit-faq-content">
						{questions.map(([question, answer]) => (
							<details key={question} className="image-edit-faq-item group">
								<summary className="gap-4 flex cursor-pointer list-none items-center justify-between">
									{question}
									<ChevronDownIcon
										size={16}
										className="text-violet-300 shrink-0 group-open:rotate-180"
										aria-hidden="true"
									/>
								</summary>
								<p className="mt-3 text-sm leading-7 text-slate-300">{answer}</p>
							</details>
						))}
						<a className="image-edit-return-link" href="#image-editor">
							Open the editor <ArrowUpRightIcon size={18} aria-hidden="true" />
						</a>
					</div>
				</section>
				<footer className="gap-6 border-white/10 py-9 text-sm text-slate-400 container flex flex-col border-t">
					<Link prefetch={false} href="/" className="font-semibold text-white">
						EzImageAI
					</Link>
					<PublicFooterLinks />
				</footer>
			</main>
		</ImageStudioShell>
	);
}
