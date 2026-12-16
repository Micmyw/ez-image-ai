import { getBaseUrl } from "@shared/lib/base-url";
import { ArrowRight, ChevronDown } from "lucide-react";
import Link from "next/link";

import { PublicPageFrame } from "../public-content/components/PublicPageShell";
import { publicPageIndexing, type PublicMetadataProps } from "../public-content/lib/indexing";
import { createPublicPageMetadata } from "../public-content/lib/metadata";
import { freeImageTools, freeTool, type ToolId } from "./catalog";
import { screenshotUrl, toolContent } from "./content";
import { ToolGuide } from "./ToolGuide";
import { ToolWorkspace } from "./ToolWorkspace";

import accent from "./tool-accent.module.css";
import styles from "./tools.module.css";

export async function toolMetadata(tool: ToolId, { searchParams }: PublicMetadataProps) {
	const { title, description } = toolContent[tool];
	const metadata = createPublicPageMetadata({
		path: freeTool(tool).href,
		title,
		description,
		index: true,
		searchParams: await searchParams,
	});
	const { shot } = toolContent[tool].guide[0];
	const { alt, width, height } = shot;
	const url = screenshotUrl(shot);
	return {
		...metadata,
		openGraph: { ...metadata.openGraph, images: [{ url, width, height, alt }] },
		twitter: { ...metadata.twitter, images: [url] },
	};
}

function StructuredData({ tool }: { tool: ToolId }) {
	const { englishLabel: name, href } = freeTool(tool);
	const { description, faq, guide } = toolContent[tool];
	const url = new URL(href, getBaseUrl()).href;
	const data = {
		"@context": "https://schema.org",
		"@graph": [
			{
				"@type": "WebApplication",
				name,
				url,
				description,
				inLanguage: "en",
				applicationCategory: "MultimediaApplication",
				operatingSystem: "Any",
				isAccessibleForFree: true,
				offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
				image: new URL(screenshotUrl(guide[0].shot), url).href,
				screenshot: guide.map(({ shot }) => new URL(screenshotUrl(shot), url).href),
			},
			{
				"@type": "FAQPage",
				inLanguage: "en",
				mainEntity: faq.map(([question, answer]) => ({
					"@type": "Question",
					name: question,
					acceptedAnswer: { "@type": "Answer", text: answer },
				})),
			},
		],
	};
	return (
		<script
			type="application/ld+json"
			dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, "\\u003c") }}
		/>
	);
}

export async function FreeToolPage({ tool, searchParams }: PublicMetadataProps & { tool: ToolId }) {
	const { englishLabel: name, href } = freeTool(tool);
	const { subtitle, guide, faq } = toolContent[tool];
	const index = publicPageIndexing(href, await searchParams).index;
	return (
		<PublicPageFrame compact>
			<div className={`${styles.content} ${accent[tool]}`} lang="en" data-tool={tool}>
				{index && <StructuredData tool={tool} />}
				<ToolWorkspace tool={tool} name={name} subtitle={subtitle} />
				<ToolGuide guide={guide} />
				<section className={styles.faq} id="questions">
					<h2>Common questions</h2>
					<div>
						{faq.map(([question, answer]) => (
							<details key={question}>
								<summary>
									{question}
									<ChevronDown size={18} />
								</summary>
								<p>{answer}</p>
							</details>
						))}
					</div>
				</section>
				<section className={styles.related}>
					<h2>More free image tools</h2>
					<div>
						{freeImageTools
							.filter((item) => item.id !== tool)
							.map((item) => (
								<Link key={item.id} className={accent[item.id]} href={item.href} prefetch={false}>
									<img
										src={`/images/image-tools/guides/${item.id}-preview.webp`}
										alt=""
										width={240}
										height={160}
										loading="lazy"
									/>
									<span>
										<strong>{item.englishLabel}</strong>
										<small>{item.englishDescription}</small>
									</span>
									<ArrowRight size={18} />
								</Link>
							))}
					</div>
				</section>
			</div>
		</PublicPageFrame>
	);
}
