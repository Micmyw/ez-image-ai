import { ImageStudioShell } from "@shared/components/ImageEditorSession";
import Link from "next/link";
import { Suspense } from "react";

import { ImageToolWorkspace } from "../../../modules/image-tools/components/ImageToolWorkspace";
import { AnimalStudio } from "../../../modules/portrait-trends/components/AnimalStudio";
import { TrendPage, trendMetadata } from "../../../modules/portrait-trends/components/TrendPage";
import { drawAnimal } from "../../../modules/portrait-trends/lib/animal";
import type { PublicMetadataProps } from "../../../modules/public-content/lib/indexing";

export async function generateMetadata({ searchParams }: PublicMetadataProps) {
	return trendMetadata("animal", await searchParams);
}

export default async function AnimalTwinPage({ searchParams }: PublicMetadataProps) {
	const search = (await searchParams) ?? {};
	const editorFilters = Object.fromEntries(
		Object.entries(search).filter((item): item is [string, string] => typeof item[1] === "string"),
	);
	return (
		<ImageStudioShell>
			<TrendPage trend="animal" search={search}>
				<AnimalStudio initialAnimal={drawAnimal()}>
					<Suspense fallback={<output aria-live="polite">Loading photo editor…</output>}>
						<ImageToolWorkspace
							searchParams={Promise.resolve(editorFilters)}
							preferExplicitBrowserDraft
						/>
					</Suspense>
					<p>
						For fun, with a random or hand-picked match.{" "}
						<Link href="/terms#prohibited-content" prefetch={false}>
							No adult or NSFW content.
						</Link>
					</p>
				</AnimalStudio>
			</TrendPage>
		</ImageStudioShell>
	);
}
