# English reference image editor

The English page at `/reference-image-editor` targets editing one image using visual guidance from a second image. The title and H1 are “AI Image Editor with a Reference Image”. The existing `/image-to-image` retains general image-to-image intent and links to the new editor.

## Evidence and scope

For 2026-12-14 through 2026-12-20 Bing reported “edit image with prompt other images online ai” with 4 impressions and 1 click and its “ia” variant with 6 impressions and 1 click. Both clicks landed on the homepage on December 17. Neither the unique person count nor the precise task is known. The title is an editorial interpretation. It does not appear verbatim in the 178 visible Google Web queries for the same period. The separate Google query “ai image to image generator” recorded 1 impression and 0 clicks on the existing page. See the local export at `output/keyword-review-20261222/queries.csv`.

## Two-image editing

On this route the first slot is the photo to edit and the second supplies visual guidance. The picker supports two files at once. With empty slots, Try sample pair fills both. With a main photo selected, Try sample fills only the second slot. Style starts selected. The prompt is real editable text on first render. Background and Lighting replace only the recognized default, leaving additional text intact. Local swatches are optional visual feedback and never gate generation.

The guest view keeps files in the browser. Sign-in carries the files and prompt together in the existing private, expiring browser draft. The two files count against the existing local draft budget. Each file uploads automatically in the signed-in workspace. Both slots must be approved. Preparation may quote the current draft but does not create a job. Start edit uses the existing explicit submission and funding checks. The ordinary single-image guest trial is unchanged. No new pricing or database migration is required by this feature.

The default selection is MiniMax H3 Image 1K. The other compatible products are GPT Image 2, Nano Banana 2 Lite, GPT Image 2.6 Flare and GPT Image 2.6 Sunburst. Both inputs are private. Authorization, the quote, admission, retry, restoration and dispatch preserve the two ordered identities. Only the model request receives two signed transfer URLs. The primary input remains the root of the edit. An incomplete or stale pair must never silently become a single-image job.

## Screenshot evidence

The three WebP files under `apps/saas/public/images/image-tools/guides/image-to-image-*` are captures from the local editor at a 1440 CSS pixel viewport and 2× device scale. The public kingfisher and woodland assets are `style-before-960.03273c358179.webp` and `nano-mouse-tea-640.f98e2fa7a38db6a7.webp`. The guide shows the actual two slots, the automatic palette and the editable default with model controls. The comparison slider uses illustrative artwork in `image-to-image-artwork.json`.

A local password sign-in used an isolated PostgreSQL account with two public example files. Browser fixtures intercepted the media uploads, review, quote and submit requests. The test compares the uploaded bytes, asset roles, default prompt and idempotency key. Separate database integration tests check admission, retry and dispatch. Adapter tests capture the ordered model payload for each supported product. No paid generation was made.

## Follow-up

After release, verify the canonical, sitemap and URL Inspection status separately from usage. Check crawl state, the selected canonical, rendered content and internal links before attributing non-indexing to content quality. Compare Google and Bing query overlap across the homepage and both editors. The consented `reference_look_applied` event records the selected mode only. Repeat selections and restored drafts may count again. Use actual edit completions and downloads alongside traffic to judge the change.
