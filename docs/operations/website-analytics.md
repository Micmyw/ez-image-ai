# Website analytics

Implementation: 2026-10-21. These workspace changes are local; no production migration or deployment has been performed for this change.

## Services and scope

- PostHog transport, public build variables and mandatory launch identifiers are retired. Existing private environment values and the external account are not deleted. Historical manifests can still contain an optional `posthogProject` field.
- First-party `/api/analytics/traffic` increments finite hourly counters by public path category, source category and coarse device. Requests omit credentials and referrer headers. It rejects cookies, authorization, privacy signals, known bot user agents, extra fields and foreign origins. There are no visitor IDs, IPs, raw UAs, account links, prompts, media or per-visit rows. This is best-effort JavaScript page-view measurement, not a unique-user count, impression count, bot-proof counter or payment denominator.
- Detailed `/api/analytics/events` uses the existing allowlisted event schema, server-resolved account identity and a random hashed browser cookie. The server independently checks current permission and trusted geography. Generation diagnostics contain text-length buckets, input counts, public model/options and stages, never text or file contents. Browser outcomes remain observations, not billing truth.
- `/admin/analytics` separates anonymous views, observed browsers, server registration cohorts, generation outcomes and verified financial evidence. The private Chinese report includes the top 50 generation diagnostic groups. Source/device filters apply to detailed populations. Anonymous counters use the time/device filters and always show all broad source categories: an exact detailed source such as `www.google.com` cannot be isolated from a stored `google` category. Hourly aggregates expose their rounded UTC start; rolling conversion ranges retain their original exact boundary.

## Image editor requests

The browser sends `observations` together with the sanitized `path` and optional `firstTouch`. Each observation has its own UUID and allowlisted event. The site and API must switch together. Refresh older pages after the switch.

Image actions on the same page and browser session can share one request. The browser flushes after 500 ms from the first event, at 12 observations, when the page becomes hidden or when the visitor leaves. A second visible result starts another group. The queue stays in memory and does not retry. A consent change, sign-out, account change or changed browser session invalidates pending observations. Other event types use the same envelope with one observation. Upload, generation, preview and billing never wait for this request.

The server checks origin, permission, browser session and every event before writing. It resolves the current account once per request and charges the 90-per-minute limit by observation, including repeated IDs from earlier requests. One atomic database statement applies the limit and inserts new rows. Only a newly inserted eligible event may trigger vendor reporting. The browser measures the click-to-visible interval with its monotonic clock. Server arrival times can be shared within a group and should not be used to infer how long a customer waited.

## Permission and geography

`GET /api/analytics/policy` is private/no-store. Geography is read only from the proxy selected by `MEDIA_TRUSTED_PROXY_PROVIDER`. It is not embedded in cacheable public HTML. `ANALYTICS_OPT_OUT_COUNTRIES` is a comma-separated server setting; its initial default is `US`. Set it to an empty string for worldwide opt-in. Configure any additions only after checking the applicable requirements; no-cookie measurement is not a universal legal exemption. EEA, UK and Switzerland always require opt-in even if mistakenly listed. Unknown/unconfigured countries fail closed.

Explicit acceptance writes `consent=true` and `consent_version=2` for up to 30 days. Old acceptance is renewed for the revised purposes; old refusal remains effective. Regional permission writes `consent=regional` for one day and is re-evaluated on each document and every server ingestion; it is not fabricated explicit consent and does not enable blog advertising. Refusal and GPC/DNT override regional defaults. Anonymous totals do not wait for optional consent but honor refusal and privacy signals. Business records, authentication and generation are independent of the choice.

A nonmodal banner appears only where a choice is required. The global Privacy settings control reopens choices on public and account pages. Declining removes optional attribution/browser state, cancels pending events, denies vendor consent and stops Clarity including cookieless replay. Essential product storage remains available.

## PVUV

### Animal Twin and Fashion Show Front Row

Open the local PVUV dashboard and choose **功能**. The first table shows page visitors, pageviews, unique visitors per action and total actions for each tool. The second groups entry clicks by placement. Select **今天** for the partial UTC day. Use **页面** to check visits to `/what-animal-do-i-look-like-ai` and `/fashion-show-front-row-ai`, including direct and search arrivals. The existing SDK owns pageviews. Switching the animal on the same page does not add a visit. A click can fail to load the destination and a direct visit needs no site click. Avoid adding visitors across rows or treating these counts as an ordered funnel.

| Event                                                        | Counted action                                                                                                                                                                                        |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `portrait_showcase_viewed`                                   | At least half the homepage picker is visible in the foreground with its center unobstructed for one continuous second. This measures the picker, once per opening, independent of the selected slide. |
| `animal_twin_preview_selected`, `front_row_preview_selected` | A visitor switches to the corresponding preview. The default slide and repeated selections of the current slide are excluded.                                                                         |
| `animal_twin_clicked`, `front_row_clicked`                   | The visitor activates a link into the tool. Break down by `prop:animal_twin_entry` or `prop:front_row_entry` respectively. Each key belongs to a single event.                                        |
| `animal_twin_upload_clicked`, `front_row_upload_clicked`     | The visitor opens the file picker, including when they cancel.                                                                                                                                        |
| `animal_twin_photo_selected`, `front_row_photo_selected`     | A valid photo is selected locally. Restored drafts are excluded. This does not prove server acceptance or content approval.                                                                           |
| `animal_twin_sign_in_clicked`, `front_row_sign_in_clicked`   | The visitor chooses to continue through sign-in.                                                                                                                                                      |
| `animal_twin_generate_clicked`, `front_row_generate_clicked` | The visitor requests image generation or reviews the video cost. Passive quotes are excluded.                                                                                                         |
| `front_row_confirm_clicked`                                  | The visitor confirms the video cost. Retries are excluded. Check the job and ledger separately for completion and charges.                                                                            |

Both tools share `homepage_popup`, `desktop_menu`, `mobile_menu`, `sidebar`, `footer` and `related_tool` placements. Animal Twin also uses `quick_start` and `image_tools`. Front Row also uses `video_templates`. The previous showcase IDs remain readable for historical reporting.

The server forwards only newly recorded, consented observations with a PVUV visitor or signed-in user identity. Internal accounts, impersonation, bots and prefetches are excluded. The new properties contain only the placement. Files, file names, prompts, task IDs, selected animal, outfit, redirect parameters and private URLs are excluded. Missing rows may indicate no recorded activity, blocked analytics or a stale report. The private daily collector stores aggregate counts only. Avoid generating synthetic events against the production property.

### Starter plan

For the USD 9.90 monthly Starter plan with 250 credits, read event totals and unique visitors separately. PVUV groups a property across event names, so views and clicks use distinct keys.

| Event                         | Meaning                                                                                   | PVUV breakdown            |
| ----------------------------- | ----------------------------------------------------------------------------------------- | ------------------------- |
| `starter_plan_viewed`         | The offer was visible in the browser.                                                     | `prop:starter_view_entry` |
| `starter_plan_clicked`        | A visitor deliberately activated the offer, including an already selected Starter option. | `prop:starter_entry`      |
| `starter_sign_in_requested`   | The visitor chose to continue through sign-in with Starter selected.                      | None                      |
| `starter_checkout_requested`  | The browser requested checkout with Starter selected.                                     | None                      |
| `starter_checkout_redirected` | The browser initiated navigation to checkout.                                             | None                      |
| `starter_checkout_failed`     | The browser reported a failure while starting checkout.                                   | None                      |

The two breakdowns use `homepage_popup` (homepage showcase), `homepage_pricing`, `create_pricing`, `pricing_page`, `editor_offer` (image editor) and `plan_picker` (upgrade dialog). One visitor may appear in multiple entries. Use the event total for unique visitors across entries.

Each mounted offer counts at most one view. The browser looks for a foreground page, at least half of the offer in the viewport and an unobstructed center for one second. A faster click also records a view. Repeat clicks can outnumber views. Compare unique visitors for the same entry and time window, starting when both events are available. Historical click records contain no exposure count.

Showing an offer, restoring a choice after sign-in, switching billing periods and continuing to checkout add no Starter clicks. The four actions in the picker record `starterEntry=plan_picker` in first-party diagnostics and send no custom properties to PVUV. They describe the selection at the time of the action, including after a plan change. They cannot establish the original offer, a completed sign-in, the checkout page loading or an actual charge.

Only newly recorded, consented public observations from non-internal visitors are forwarded. PVUV needs a valid visitor or account ID. Extra public image tool paths are allowlisted only for the editor offer and its inline plan picker. The site discards query values and sends no page path, plan data, error details or order identifiers in these events to PVUV. Check verified production receipts for Starter payments. The general `purchase` event also includes other products and renewals.

### Service and settlement events

The EzPic PVUV site has public ID `rTVWLsSg`. On the canonical website its tracker loads after analytics permission. It measures public pageviews, engagement and Web Vitals and identifies signed-in customers by opaque account ID. The browser filters both SDK transports, including beacon delivery on page exit. Only public page events, sanitized campaign values, referring origins and numeric measurements are forwarded.

Better Auth reports `signup` from the committed user creation hook. A valid first-party `_pv_id` can link the signup to a visit. The Stripe, PayPal and Waffo settlement processors report `purchase` from a verified live payment, including eligible renewals, credit packs and Image Pass. When Stripe reconciliation records a live invoice first, it uses the same payment ID as the webhook. The payment read resolves the buyer and the actual currency and amount independently of the admin bot settings. A SHA-256 event ID identifies each creation or payment across duplicate callbacks and delivery retries. PVUV sums USD revenue. These events are best effort, with one bounded retry for an interrupted or transient delivery.

Apply `20261201010000_pvuv_analytics_consent` before updating the site and jobs readers. Set the site-scoped, ingest-only `PVUV_INGEST_TOKEN` in the private runtime configuration for both the website and the payment jobs. To verify the credential, submit `{"events":[]}` to the site's events endpoint. A valid key returns HTTP 200 with zero accepted events. The canonical site origin enables reporting in production. Local development and sandbox payments do not feed the live reports. A signed-in choice or checkout updates the account permission used by asynchronous payments. It expires with the recorded choice, with a one-day fallback for an older consent cookie.

### First day after signup

The private PVUV funnel “注册后 24 小时内看到图片” follows the same clean visitor from `signup` to `image_result_visible` in order within one day. The private report collector requests these steps directly, independently of the seven-day purchase funnel. Each UTC run considers up to seven signup days ending two days before the run. December 12, 2026 was the first full UTC day of result tracking. In PVUV, select the same signup dates when checking a report.

For each review, check the source timestamp, then `signupResult24h.status`, `lastSuccess` and `latest.period` in the private PVUV snapshot. An unavailable diagnostic retains its last successful values. Use a fresh read before acting on stale figures. Report `visibleResultVisitors` out of `signupVisitors`. Device counts are omitted when they cannot be reconciled. Overlapping windows share visitors.

Compare the same registration period with eligible accounts, submitted and admitted jobs, reviewed outputs and first payments in the business reports. If jobs succeeded but views are missing, check consent, identity linkage, delivery, decoding and visibility before changing the editor. If few jobs were admitted, trace deliberate Generate actions, draft recovery and review outcomes first. A visible image can also be a reopened result. Changes in recording coverage alone cannot establish improved delivery or sales.

## GA4 and Clarity

Set the public collection IDs `NEXT_PUBLIC_GOOGLE_ANALYTICS_ID` and `NEXT_PUBLIC_CLARITY_PROJECT_ID` before building. No management keys belong in public variables. Use the existing Cloudflare prepare/build workflow; build or secret preparation is not deployment. `ANALYTICS_OPT_OUT_COUNTRIES` is a runtime server setting.

GA4 measures only allowlisted public pages with sanitized UTM page locations and origin-only referrers. Advertising signals and advertising storage are denied. Clarity covers public pages and both generation workspaces, including `/create?mode=video`; account, admin, billing and private history routes are excluded. Unexpected URL parameters or fragments disable replay. Approved editor job/videoJob references can appear in recorded URLs. Private previews, account menus and embedded private panels are explicitly masked. Native text inputs and dropdown contents are always masked by Clarity; do not mirror input text into DOM or tags to bypass this restriction.

Enable Consent Mode in the Clarity project before release and confirm new recordings. The integration sends `consentv2` with `analytics_Storage` granted only when permitted and `ad_Storage` always denied. Denial alone can retain cookieless recording, so the SDK `stop` API is also called. Deferred scripts recheck permission at load. The SDK is restarted only when permission and route allow it.

Custom tags use the `generation_` prefix: mediaKind, phase, publicModel, textLength, inputCount, supported options and bounded reason. Events include image/video editing, upload, quote/confirmation, submitted and result stages. Select these tags/events in Clarity to inspect where a journey stalls. They never call `identify` or send account IDs, raw prompts, file names or private media URLs.

Official references: [masking](https://learn.microsoft.com/en-us/clarity/setup-and-installation/clarity-masking), [ConsentV2](https://learn.microsoft.com/en-us/clarity/setup-and-installation/clarity-consent-api-v2), [client events/tags](https://learn.microsoft.com/en-us/clarity/setup-and-installation/clarity-api), [SDK lifecycle source](https://github.com/microsoft/clarity/blob/master/packages/clarity-js/src/clarity.ts).

## Database and verification

### Homepage idea click report (2026-11-13)

`homepage_idea_preview_selected` records a switch to another preview by thumbnail, arrow, swipe or wheel.
`homepage_idea_selected` records popup Create and homepage-card clicks. Their bounded public
`homepageIdea` and `homepagePlacement` dimensions are retained in `growth_event.diagnostics`.
Automatic opening/reveals are not clicks. `/admin/analytics` groups both totals and distinct
browser session hashes by idea and placement using its existing range/source/device filters
and internal-session exclusions. Historical card events default to `quick-start`.
Existing consent, transport, retention and administrator access apply. There is no new table,
migration or external tracker for this report.

### Existing storage checks

Apply `20261021100000_growth_event_funnel` followed by `20261021120000_anonymous_traffic_diagnostics` before deploying the consumers. Both tables use the existing private application-role/RLS boundary. The aggregate endpoint has a global 12,000-request/minute ceiling. Client page deduplication is memory-only.

The existing cleanup workflow's 15-minute upload maintenance also prunes analytics. Each sweep deletes up to 1,000 counters and 1,000 detailed observations older than 90 days, and up to 1,000 analytics rate-limit buckets whose windows ended more than one day ago. Oldest eligible rows go first. With a healthy scheduler and no backlog or locks, an eligible row is picked up at the next 15-minute slot. Successful sweeps can remove up to 96,000 rows per table each day. Backlogs, locks and failed runs can extend the delay.

Deploy the updated maintenance receiver before the site writer so retention runs independently of site traffic. Both changes use the existing database schema. Ingestion uses one atomic statement to apply rate admission and write the observation.

Focused tests cover region trust, explicit refusal/version renewal, source sanitization, anonymous credentials, immutable registration attribution, SDK start/revoke, generation payload limits and private Chinese labels. The migration and atomic SQL were exercised on an isolated local PGlite PostgreSQL engine. Browser tests intercept external vendors and business APIs; this validates local integration behavior, not actual Microsoft/Google ingestion, payment, generation or dashboard visibility. Production migration, deployment and authenticated vendor-dashboard verification are NOT_RUN.

Final local verification on 2026-10-21: 151 SaaS, 38 API, 122 web-host and 2 Cloudflare build-policy checks passed. Both isolated PostgreSQL integration cases passed, including the independent anonymous source categories, and the 8 affected Chinese-admin checks passed again. Three browser scenarios passed for opt-in, regional permission and privacy signals, including first-touch persistence across navigation and optional-cookie cleanup after refusal. SaaS, API and web-host type checks, affected-source formatting/lint and `git diff --check` passed. Temporary browser and database processes were stopped after verification.

See [conversion and attribution](./conversion-funnel-attribution.md) for cohort and payment evidence semantics. Historical September PostHog connectivity evidence is retired and does not certify this implementation.
