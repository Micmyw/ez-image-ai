# HappyWan and HappyWan Prime on EzImageAI

Research and pricing snapshot dated 2026-12-13. Local verification completed on 2026-12-14 (UTC+8). This document records implementation and release requirements. The site owner requested publication of the official showcase clips on December 14. Independent confirmation of commercial redistribution rights remains outstanding.

## Product and evidence

- The Alibaba Cloud Model Studio entries for happywan and happywan-prime, updated December 8, describe the same capabilities. Prime prioritizes generation speed. There is no measured speed multiplier or quality advantage for this installation.
- The December 11 English HappyWan Video Generation Prompt Guide shows how viewpoint and camera movement change a scene. OpenArt's HappyWan frame editor grouped optional frames, audio and output controls with a five-second 720p default. Kie's HappyWan marketplace page separates regular and Prime pricing.
- Someone trying a shot needs to see the movement, translate it into a prompt, and understand the extra cost of Prime before spending credits. The working hypothesis is that watching a shot, trying its directions and comparing the same settings in one place makes this decision easier. This has no conversion or search-volume measurement yet.
- Use one English tool at `/happywan` for both models. The shared English video picker on the homepage and Create also offers both choices. The reel changes independently of the draft. Applying a camera prompt is explicit and undoable. Keep the first frame, audio setting, duration and framing when changing models. Muting the player only changes playback.

## Contract

The source contracts are Kie Market `market/happywan/video.md` and `market/happywan/video-prime.md`. The request subset, retrieval date and source hashes are recorded in `packages/ai/media/catalog/fixtures/kie-happywan-2026-12-13.json`. The browser submits the product keys below. Server code selects the Kie model and signs the immutable input.

| Product key            | Kie model              | Display name   |
| ---------------------- | ---------------------- | -------------- |
| `video-happywan`       | `happywan/video`       | HappyWan       |
| `video-happywan-prime` | `happywan/video-prime` | HappyWan Prime |

- New quote and job snapshots freeze `happywan-video-2026-12-13.1`. Creation uses the jobs createTask API. Recovery reads the accepted task through recordInfo and checks the frozen product, provider and model. An uncertain submission keeps the original attempt and reservation.
- Text or one opening image with a prompt, up to the existing 10,000-unit text safety limit. Accept JPG, PNG and WebP up to 10 MB with both sides from 240 to 8,000 px and a maximum aspect ratio of 8 to 1. The shared image path normalizes WebP. Validate dimensions again on the server.
- Whole seconds from 2 to 30. Although the provider documents up to 45, the current output review path covers only 30. No automatic duration, end frame, multiple references, video input, editing or extension. Those require separate input review and billing support.
- 480p, 720p or 1080p. Framing can be adaptive, 16:9, 9:16, 1:1, 4:3, 3:4 or 21:9. A fresh tool draft starts at five seconds, 720p, 16:9 and audio on. The image-mode catalog default is adaptive. Switching an existing draft to an opening image preserves compatible settings. Kie receives an integer duration, uppercase resolution, boolean audio, MP4 output and enabled NSFW checking. A first frame uses only `first_frame_url`.
- Existing signed-in access, shared credits, moderation, storage, workflow and settlement rules apply. Image Passes confer no video access. Quote creation and confirmation still require current server eligibility, catalog readiness and cost coverage.

## Pricing

The owner selected the MAGI-2 approach with a fixed two-second base and a fixed amount per additional second. The two rightmost columns show the resulting five-second prices in site credits. The USD column records the Kie HappyWan marketplace and Prime pricing table output-video rates for the supported inputs. No input video is accepted.

| Model          | Size  | USD per second | 2 s base | Standard extra second | Annual extra second | Standard 5 s | Annual 5 s |
| -------------- | ----- | -------------: | -------: | --------------------: | ------------------: | -----------: | ---------: |
| HappyWan       | 480p  |          0.050 |       27 |                     8 |                   7 |           51 |         48 |
| HappyWan       | 720p  |          0.100 |       40 |                    14 |                  13 |           82 |         79 |
| HappyWan       | 1080p |          0.200 |       65 |                    28 |                  25 |          149 |        140 |
| HappyWan Prime | 480p  |          0.068 |       32 |                    10 |                   9 |           62 |         59 |
| HappyWan Prime | 720p  |          0.140 |       50 |                    20 |                  18 |          110 |        104 |
| HappyWan Prime | 1080p |          0.280 |       84 |                    39 |                  35 |          201 |        189 |

A first frame, aspect ratio or audio choice does not change the amount. The retail version is `happywan-retail-2026-12-13.1`. The public schedule is an estimate. The server checks the full cost floor and annual eligibility and reserves credits only at confirmation. Never update an accepted quote to a newer rate.

## Official reel evidence

These four clips come from the English Alibaba Cloud Model Studio HappyWan Video Generation Prompt Guide, selected from 93 examples. The guide snapshot has SHA-256 `9d97ffcf336c2d57d702250bf967cd1d56ba42fce994973da39de34465a27535`. No specific Prime attribution or EzImageAI generation receipt is established. The editable English prompts are original directions for the depicted moves.

| Local stem  | Motion                               | Seconds | Original file        | Original SHA-256                                                 | Local MP4 SHA-256                                                |
| ----------- | ------------------------------------ | ------: | -------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------- |
| fireline    | Low-angle orbit around a firefighter |      15 | 6a4b3c2d1e0f964f.mp4 | dbccec50a3f8e169dae0a481e5c197ff01f556d2671f6ebf8d12f1f3e3e9d961 | e34c0f2677a15afbea9cad773a65c53684e6d9e9db507dc5acd6d4044d7230c5 |
| red-canyon  | First-person flight through a canyon |      10 | 6a4b3c2d1e0f964e.mp4 | bbddc8d584f751a2a9da20a0040babe840128f3791ba983951f0c24495d75012 | 0bd8ea3491a13041185765edf8ffe7ac16bae6c1d72c894d3d855d6a7a4c9778 |
| orbit       | Cockpit tracking shot                |      15 | 6a4b3c2d1e0f9648.mp4 | f8518b161c4a192607b6e904b1c98eaa0bce467360d748c67b15ccbd17a297f1 | c318a229b73085e48c4b6cc54f874c567b7bf19ad0abe7c88b04e0e2dcdbdcce |
| first-light | Spiral ascent through a forest       |      20 | 6a4b3c2d1e0f964d.mp4 | 9ec9fda4850e0545e0cd6cb5ce571e84bd4e1ba3db440b36112815e008f0d75e | 4f306eda1cf49a2b432e2abaafc056c810c802eb03a087ca269b632978c94f47 |

Assets in `apps/saas/public/videos/happywan/` are local 1280 × 720 H.264/AAC fast-start MP4s at 24 fps, 14,756,910 bytes total, with 1600 × 900 WebP posters, 368 × 207 thumbnails and English WebVTT sound captions. Only the active clip plays. Respect reduced motion and data saver, pause offscreen and offer full-screen viewing.

The public guide establishes provenance. Explicit permission for commercial self-hosting of its examples and soundtracks was not verified. The publication decision is recorded above. If a rights holder requests removal, replace or remove the affected clips, posters, thumbnails, captions and associated prompts together. No external media links or provider credits are inserted into public copy.

## Search and answer discovery

One English canonical answers the generation, HappyWan versus Prime, first-frame, camera prompt and credit-cost intents. Keep key distinctions, exact site limits, the five-second comparison table, steps, an example prompt and FAQs in server-rendered HTML. The page uses its own title, description, social cover and WebPage, WebApplication and BreadcrumbList data. Avoid invented ratings, offer prices, sample upload dates and performance claims.

Verify discovery via English navigation, picker, footer, sitemap and `/llms.txt`. Non-English menus have no new entry. Language fallback URLs point to English and stay out of the index. Job and resume states are private and non-indexable. At release, check the live canonical and crawlable assets, then monitor impressions for both branded terms and progression from example to confirmed generation. Indexing, rankings, rich results and inclusion in generated answers are unmeasured.

## Rollout and rollback

The tested checkout includes local MAGI-2 changes. The HappyWan page reuses its confirmation, account pricing and upload helpers, English action strings and scoped video workspace. Include those shared sources and the preceding `20261212151000_magi_2_quote_pending_evidence` migration when assembling a release. Neither a Sand credential nor an enabled MAGI-2 price card is needed for a HappyWan request.

1. Keep the rights assessment above with the release record. Confirm the effective Kie prices. Apply `20261213152200_happywan_quote_pending_evidence` after the preceding migrations including MAGI-2. It extends the pending-video quote constraint without rewriting historical jobs.
2. Ship compatible quote readers, workflow, provider submission, callback, verification, settlement and recovery consumers before enabling new requests. Preserve the existing Kie credentials, callback settings, output host policy, authenticated access, video safety and cost policy. Check the packed `VIDEO_RUNTIME_CONFIG` stays within 5,000 bytes.
3. Enable the separate server setting `HAPPYWAN_PRICE_ACCEPTED_VERSION=kie-happywan-2026-12-13.1` with the existing `VIDEO_PRICE_BASIS` and ready video workflow. For Git builds, set only the dedicated `HAPPYWAN_BUILD_PRICE_VERSION=kie-happywan-2026-12-13.1` overlay, first on the workflow trigger and then on the site trigger once a compatible workflow is serving traffic. The old Kie approval alone does not enable HappyWan. Check the public page, signed-in catalog, both 720p quotes and annual eligibility before any authorized paid smoke test.
4. To suspend new use, remove the build overlay and redeploy the site with its previous policy, then remove the workflow overlay. If the base policy itself contains an approval, remove it there as well. Keep all readers and Kie recovery paths serving accepted work. Preserve the additive constraint and historical pricing, reservation and settlement records.

## Local acceptance

- The original development checkout applied 95 migrations in isolated PostgreSQL 16 databases. The release checkout includes only the two new video constraints on top of 88 existing migrations. The protected RPC test exercises both annual quotes, confirmation and receipt replay with the tariff disabled. The database suite checks input dimensions and quote identity.
- In the workflow integration test, both five-second 720p orders used the actual pricing functions and shared credits. With simulated external responses, each job passed prompt and output review. Replaying the workflow left one Kie request and one settlement of 82 or 110 credits. Playback was unavailable before approval and remained unavailable to a different account afterward.
- The public Playwright tests exercise local media with simulated account responses. They cover desktop and phone sizes, manual playback and captions, first-frame handling, changed quotes, lost responses, sign-in, language boundaries, internal links and metadata. The adjacent MAGI-2 suite checks shared controls. Browser screen sizes were emulated.
- No live provider job, payment, production configuration change, publication, external asset upload or CI run is certified by these checks.
