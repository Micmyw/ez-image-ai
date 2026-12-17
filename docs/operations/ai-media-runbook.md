# AI media operator runbook

For active result polling and additional AI Providers, see
[Generation orchestration and additional Providers](./provider-generation-orchestration.md).

This runbook is for the production AI image/video subscription foundation. PostgreSQL is the business source of truth. Cloudflare Workflows, PayPal, Waffo, optional legacy Stripe maintenance, AI providers, S3/R2, Sightengine, and Sentry are external systems whose successful local mock tests do not prove live connectivity.

## 1. Accounts and environment

Prepare separate production and staging accounts/projects for PostgreSQL, Cloudflare Workflows, PayPal, Waffo, private S3/R2-compatible storage, Sentry, Sightengine, and every enabled AI provider. Current EzPic image submissions use Kie only. OpenRouter may be configured as a worker-only recovery provider while already-frozen historical image attempts are drained, but it must not be enabled for new submissions. Prepare Stripe scopes only where historical Stripe subscriptions require maintenance. Restrict production access with SSO/MFA and least-privilege service identities.

Start from `.env.local.example`. Production must use `NODE_ENV=production`, non-mock
`MEDIA_PROVIDER_ADAPTER`, `MEDIA_SAFETY_ADAPTER=sightengine`, strong Better Auth and Webhook
secrets, and one HTTPS origin shared by the public landing and authenticated SaaS routes.
`NEXT_PUBLIC_SAAS_URL` is the only canonical public origin. `MEDIA_BUCKET_NAME` is authoritative;
`S3_BUCKET` is unsupported. Keep server secrets out of `NEXT_PUBLIC_*` values and the repository.

Feature gates:

- `MEDIA_GENERATION_ENABLED`: global generation kill switch.
- `LEGACY_AI_STREAM_ENABLED`: development-only compatibility route; production always rejects the legacy unmetered AI stream.
- `MEDIA_MODERATION_ENABLED`: required before public/user-visible generated output.
- `MEDIA_NANO_BANANA_2_LITE_ENABLED`, `MEDIA_NANO_BANANA_ENABLED`,
  `MEDIA_NANO_BANANA_2_ENABLED`, `MEDIA_NANO_BANANA_PRO_ENABLED`,
  `MEDIA_GPT_IMAGE_1_5_ENABLED`, `MEDIA_GPT_IMAGE_2_ENABLED`,
  `MEDIA_GPT_IMAGE_2_5_FLARE_ENABLED`, `MEDIA_GPT_IMAGE_2_5_SUNBURST_ENABLED`,
  `MEDIA_SEEDREAM_4_ENABLED`,
  `MEDIA_SEEDREAM_4_5_ENABLED`, `MEDIA_SEEDREAM_5_LITE_ENABLED`, and
  `MEDIA_SEEDREAM_5_PRO_ENABLED`: independent gates for the twelve public Kie image products.
- `MEDIA_KIE_IMAGE_CERTIFIED_CATALOG_VERSIONS` is retired and ignored. Since September 14,
  catalog updates no longer require certification configuration in deployment, catalog access,
  production configuration validation, or frozen-job dispatch. Existing environment values may
  remain during deployment; generation/model switches and configured provider routes control availability.
- `MEDIA_OPENROUTER_IMAGE_ROUTES_CERTIFIED`: legacy recovery gate required only while OpenRouter is
  configured for already-frozen historical attempts. It does not make OpenRouter eligible for a new
  quote and cannot certify Kie.
- `BILLING_ENABLED`: validated billing configuration only. It is not currently wired as an
  ingress, worker, queue, or schedule kill switch and must not be used to coordinate the F6
  cutover; pause those execution paths with the actual deployment and scheduler controls.
- `ERROR_MONITORING_ENABLED`: Sentry emission.
- `MEDIA_*_QUEUE_LIMIT` and provider/model limits: shed load without changing stored jobs.

Before release, validate environment parsing, verify that the selected Provider credential exists, and confirm public origins exactly match deployed origins. Do not run production with mock/test adapters.

## 2. Database migration and backup

Take a restorable PostgreSQL backup before every production schema change and record its checksum, database version, migration SHA, and restore target. Restore the backup into an isolated environment at least quarterly.

For an empty database:

```bash
DATABASE_URL=<empty-database-url> pnpm db:migrate:deploy
DATABASE_URL=<empty-database-url> pnpm db:migrate:drift
```

For an existing Supastarter deployment, do not blindly apply the initial foundation migration. Follow `packages/database/prisma/migrations/README.md`: diff the real database, review the deployment-specific SQL, test it against a restored staging copy, verify invariants, then baseline only after the schema exists. A clean Prisma diff is not sufficient baseline evidence because Prisma does not fully model the raw SQL invariants in the migration history. Before `migrate resolve --applied`, compare `pg_constraint`, `pg_trigger`, and `pg_indexes` with the committed migration SQL and explicitly prove that the named credit/account/lot/reservation/allocation CHECK constraints and the `credit_ledger_entry_immutable` trigger exist and are enabled. Apply any missing raw invariant through reviewed deployment-specific SQL before baselining; otherwise later migrations can fail or the database can silently lose ledger protections. A drift result or missing raw invariant is a release blocker.

Apply `20260823015000_moderation_verification_recovery` only during a full API and jobs-worker
maintenance window. Stop new generation, drain in-flight upload verification, output finalization,
and settlement work, then apply the migration and deploy the matching API and recovery workers
before restoring traffic. The migration preserves historical bytes but moves legacy `READY` assets
to `QUARANTINED` with `LEGACY_EVIDENCE_UNTRUSTED`; it does not release the affected jobs' active
credit reservations. Keep moderation and finalization recovery running until every affected asset
is re-verified or resolved through an audited operator action, and never treat storage status alone
as proof that an asset is readable or billable.

For `20260825024738_add_image_edit_sessions`, verify on an isolated restored copy that legacy
`generation_job` rows remain unchanged with nullable `editSessionId` and `parentJobId`, that both
new foreign keys use `ON DELETE SET NULL`, and that no job, quote, reservation, ledger, asset, or
Outbox row is backfilled or rewritten. The media domain remains Prisma-only; do not create a partial
PostgreSQL/MySQL/SQLite Drizzle shadow schema for edit sessions. Retain the additive table and
columns during application rollback once session data exists, and prefer a forward repair.

User retry checkpoints for failed edit-session Jobs must retain the original session and branch in
the new Quote's fingerprinted private context. A root retry reuses its session with no parent; a
child retry keeps the same parent. Recovery must reject a result Job with a missing or different
session/parent, and the private context must not appear in the Job/Provider input snapshot.

Rollback application code by redeploying the previous immutable image. Prefer forward database repairs; do not reverse a migration that could discard business data. If a schema change is incompatible, disable generation/billing, restore into a new database, validate, and atomically switch the application connection under an approved incident plan.

## 3. Cloudflare Workflows and Node container deployment

Follow the [Cloudflare execution runbook](./cloudflare-workflows-runbook.md) for isolated Worker,
Workflow and Container resources, secret injection, deployment, previous-scheduler drain and
rollback. SaaS dispatch uses `WORKFLOWS_DISPATCH_URL` (full `/internal/dispatch` URL) and the shared
`WORKFLOWS_DISPATCH_SECRET`; `EZPIC_WORKFLOWS_ENVIRONMENT_ID` identifies the isolated target.
Store the existing Node runtime environment in the Worker secret `JOBS_RUNTIME_ENV`.

Build and validate the candidate before staging deployment:

```bash
pnpm workflows:type-check
pnpm workflows:build:ci
```

Docker is required for the Node image build. The CI artifact checks require no Cloudflare or
Trigger credentials and do not deploy. Confirm the executor manifest covers dispatch, provider
events, polling, reconciliation/finalization/settlement, payment events, grants, subscriptions,
upload verification, cleanup and Outbox delivery. Workflow IDs are operational hints; PostgreSQL
jobs, attempts, events, reservations and Outbox rows remain authoritative. Verify staging delivery,
Container idle stop/restart, maintenance, external integrations and rollback against the matching
Worker and Node image revision before promotion. If consumption stops, disable new generation,
inspect Outbox lag/dead letters and Workflow/Container errors, then replay only persisted events.

## 4. Private S3/R2 storage

The media bucket must be private with public listing and anonymous object reads disabled. Grant the application only the required bucket/object actions: multipart create/upload/list/complete/abort, put/get/head/delete, and signed URL operations for the one media bucket/prefix. Deny other buckets and administrative operations.

Configure CORS for the exact unified product origin, permitted `GET`, `HEAD`, and `PUT` methods,
required request headers, and exposed `ETag`; do not use wildcard origins with credentials. Set
deployment-wide `MEDIA_MAX_ACTIVE_UPLOAD_SESSIONS` and `MEDIA_MAX_STORAGE_BYTES` to the desired
per-owner limits. Upload sessions reserve expected bytes before signing; every multipart part
number and content length must match that reservation, and validation failure must enqueue
abort/delete cleanup. Validate multipart upload, abort, signed preview/download expiry, streaming
Provider transfer, soft delete followed by physical cleanup, quota release, and lifecycle cleanup
of abandoned multipart uploads. Alerts must cover cleanup dead letters and unexpected storage
growth.

Upload completion commits the immutable asset and `MEDIA_ASSET_VERIFY` event before immediately
requesting `media-verify-upload`. This request waits only for durable acceptance, with a three-second
timeout; failed or uncertain acceptance leaves the existing Outbox/verification recovery intact.
Staging cleanup runs concurrently with acceptance. Completion replays do not create another immediate
dispatch. Database leases and the moderation submission token still guard duplicate execution.

For slow preparation, correlate the asset ID in `Upload verification dispatch accepted` (or its
recovery warning) and `media.upload.verification` logs. `dispatchMs` measures acceptance latency.
On the first claimed attempt, `finalizedToTaskStartMs` measures saved-asset age at handler entry;
`stageMs` then separates claiming, storage inspection, signing/persistence (`prepared`), submission
state recording, detector submission, retrieval, and completion. Later attempts include earlier
processing time in asset age and must not be counted as initial queue latency. No signed media URL,
storage key, submission token, or raw detector payload belongs in these timing logs. An Outbox
`processedAt` timestamp acknowledges completed delivery; it does not mark dispatch start.

## 5. Payment providers and credit lifecycle

New subscription and credit-pack checkout uses PayPal and Waffo Pancake only. Configure at least one
provider as a complete group when billing is enabled; a partial production group fails launch
validation:

- PayPal: `PAYPAL_ENVIRONMENT`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, and
  `PAYPAL_WEBHOOK_ID`, plus the applicable
  `PAYPAL_PLAN_ID_{CREATOR|ULTIMATE|STUDIO}_{MONTHLY|YEARLY}` values and
  `PAYPAL_PRODUCT_ID_CREDITS_{1500|3000|5000|8000}`.
- Waffo: `WAFFO_ENVIRONMENT`, `WAFFO_STORE_ID`, `WAFFO_MERCHANT_ID`, `WAFFO_PRIVATE_KEY`, and
  `WAFFO_WEBHOOK_PUBLIC_KEY`, plus the applicable
  `WAFFO_PRODUCT_ID_{CREATOR|ULTIMATE|STUDIO}_{MONTHLY|YEARLY}` values and
  `WAFFO_PRODUCT_ID_CREDITS_{1500|3000|5000|8000}`. Do not advertise checkout unless the product
  and exact `BillingPlan` snapshot both exist. Annual bindings can identify a fixed snapshot
  with `waffo:<productId>:<versionId>`. Readiness uses the same parser as checkout.
  Monthly plans and credit packs require the native product ID.

The public subscription names are Pro, Ultimate, and Max; their stable internal keys remain
`creator`, `ultimate`, and `studio`. Verify monthly and annual fulfillment for all three. For every
Credit Pack, verify the base grant, the frozen active-subscriber eligibility decision, the exact
+20% subscriber grant, six-UTC-calendar-month expiry, replay idempotency, and that a subscription
change after intent creation cannot alter the frozen bonus. Certify refund/debt behavior separately
for each provider rather than treating PayPal and Waffo as equivalent.

Stripe is legacy-maintenance only and is never advertised for new checkout. If historical Stripe
subscriptions exist, retain both `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`, the isolated
Webhook scope, and test renewal, payment failure/recovery, cancellation, refund, portal, and
reconciliation behavior. With both Stripe secrets absent, scheduled reconciliation skips Stripe
calls and continues local PayPal/Waffo deadline processing. Exactly one configured Stripe secret is
an invalid drift state that fails closed without mutating provider or deadline state. Never directly
edit credit balances; use immutable ledger commands and reference keys.

All payment dashboards must deliver to `POST /api/webhooks/payments`. Routing uses exactly one
provider signature header and raw-body verification; never add a provider name to the request body
as routing authority. Availability also requires an active `BillingPlan` whose provider ID, plan,
interval, price, currency, and credits exactly match the canonical EzPic entitlement. Missing or
invalid configuration omits that provider for that plan instead of allowing a late checkout failure.

Treat every `BillingPlan` as an immutable provider-price snapshot. Its database `version` and
`metadata.version` must both be `1`, and `metadata.pricingVersion` must equal the deployed product
pricing version. When price or credits change, create a new provider price/plan/product ID and a new
`BillingPlan` row; never update or upsert the old row's identity, economics, version, or metadata in
place. The unique provider/price-ID key then prevents accidental reuse, while the old row remains
available for existing subscriptions and historical Webhook recovery. Until every enabled provider,
plan, and interval has a newly provisioned ID and matching snapshot for `2026-09-07.2`, paid checkout
is intentionally unavailable and production BillingPlan synchronization remains `NOT_COMPLETED`.

PayPal and Waffo have no assumed owner-scoped customer portal. Their authenticated billing action is
provider-routed cancellation. The worker routes by the provider persisted on `PaymentEvent`, keeps
Stripe on its existing reconciliation/refund path, and applies PayPal/Waffo facts only after checkout
correlation, owner, customer, amount, currency, period, and event-order checks.

For a PayPal Credit Pack, verified refund lifecycle facts can automatically apply the idempotent delta
to a cumulative proportional reversal target, including Debt when the affected credits were already
consumed. Unsupported or ambiguous PayPal refund facts remain terminal review/dead-letter cases and
must not mutate credits. For Waffo, both `refund.succeeded` and `refund.failed` currently fail closed
into manual `REVIEW`; no Credit Ledger, Purchase, Fulfillment, or adjustment mutation occurs
automatically. Investigate the provider record and persisted envelope before an audited replay; do
not convert either provider's facts into Stripe refund records or edit the immutable ledger.

Before enabling either provider in production, certify checkout, verified webhook delivery, replay,
renewal, failure/recovery, cancellation, and out-of-order delivery in its real sandbox/test account.
For PayPal, also certify cumulative partial/full Credit Pack refunds, Debt, and replay idempotency.
For Waffo, first certify the real refund payload fields, signature/authentication, correlation, event
ordering, and idempotency while preserving the current manual `REVIEW`/no-mutation result. Production
automatic Waffo Credit Pack refunds remain `NOT_COMPLETED` until that evidence exists and a separate
automatic lifecycle is implemented and certified. Record dashboard endpoint IDs and evidence outside
this repository without copying secrets. PayPal and Waffo real sandbox certification is
`NOT_COMPLETED` until those external credentials and accounts are supplied and the evidence is
captured.

The F6 Stripe refund/reconciliation migration is a coordinated stop-the-world cutover for the old billing code. Use this order:

1. Stop the old Stripe Webhook endpoint/ingress and return a retryable non-success response so Stripe retains deliveries. Pause the old payment-event delivery plus the billing-grant and subscription-reconciliation schedules using the deployed ingress and scheduler environment controls, then wait for every in-flight old worker invocation and processing lease to drain. Do not rely on `BILLING_ENABLED`; it does not stop those paths.
2. Take and verify the database backup, then apply the reviewed migrations through `20260823018000_stripe_refund_repair_authority` (including the 160 reconciliation schema and 170 continuation sequence). Do not allow the old code to run after the transaction-level uniqueness change is applied.
3. Deploy the new application and Workflow and Node executor code, verify the schema/raw invariants, the authority/receipt immutability triggers, and task registration, and keep external Stripe delivery paused until those checks pass. Before the first new reconciliation sweep, capture the complete read-only historical-refund diagnostic and open incident records for every reported refund ID. Reconciliation should replace `MISSING_LIFECYCLE` with the current lifecycle classification; non-succeeded or inconsistent legacy refunds must remain visible until reviewed.
4. Resume the new workers and Webhook ingress, drain persisted/retried PaymentEvents, and immediately run a bounded Stripe reconciliation sweep. Confirm the checkpoint completes, inspect open needs-review issues, follow the captured historical-refund cases through the forward-repair workflow below, and monitor at least one full reconciliation interval.

If the old Webhook/worker processes cannot be proven stopped, abort the migration. Letting old `refund.created` handling overlap the new schema can revoke credits for a non-terminal refund.

Refund debt means previously consumed credits were refunded externally. Keep the account debt visible to operations and allow future grants to repay it. Investigate any account/lot/reservation mismatch before granting manual credits.

## 6. Moderation, Sentry, and model certification

Configure `MEDIA_SAFETY_ADAPTER=sightengine`, `MEDIA_ALLOW_TEST_SAFETY_ADAPTER=false`, and both
Sightengine credentials in the SaaS server and Node job containers. Follow the
[Sightengine moderation contract](./sightengine-moderation.md) for the English text and static-image
models, decision thresholds, version rollout, evidence, and bounded live verification. Validate
allow, reject/quarantine, review/error, and timeout behavior using non-sensitive fixtures. Outputs
without current approved moderation evidence must not become usable assets. Approved static images
now retain their approval without daily rechecks while content and rules stay unchanged. Compatible
existing approvals migrate through an auditable metadata-only transition without another API call.

Configure Sentry release/environment metadata, server and browser DSNs where applicable, a conservative trace sample rate, and alert routing. Confirm redaction excludes prompts, provider envelopes, authorization/cookie headers, secrets, raw signed URLs, and private object keys. Alerts should cover provider failures, queue latency, transfer failures, moderation errors, credit invariant failures, Outbox backlog/dead letters, reconciliation repairs, and elevated API errors.

Use bounded staging checks to assess changed provider behavior: schema/input support, idempotency,
provider acceptance certainty, status mapping, output MIME/size, Webhook authenticity/order,
polling recovery, cancellation/cleanup, moderation, measured cost, latency, and error redaction.
Record the route, catalog/pricing version, time, results, and maximum cost. These operational
records are independent of publishing a catalog version. Model/runtime switches can disable an
unhealthy route; uncertain submissions still require recovery of the same attempt.

The current Kie image catalog and pricing version `2026-09-07.2` has 20 exact SKU cells:

| Product            | SKU                        | Catalog ceiling | EzPic Credits |
| ------------------ | -------------------------- | --------------: | ------------: |
| Nano Banana 2 Lite | `nano-banana-2-lite-1k`    |          $0.020 |             5 |
| Nano Banana        | `nano-banana-default`      |          $0.020 |             5 |
| Nano Banana 2      | `nano-banana-2-1k`         |          $0.040 |             9 |
| Nano Banana 2      | `nano-banana-2-2k`         |          $0.060 |            13 |
| Nano Banana 2      | `nano-banana-2-4k`         |          $0.090 |            19 |
| Nano Banana Pro    | `nano-banana-pro-1k`       |          $0.090 |            19 |
| Nano Banana Pro    | `nano-banana-pro-2k`       |          $0.090 |            19 |
| Nano Banana Pro    | `nano-banana-pro-4k`       |          $0.120 |            25 |
| GPT Image 1.5      | `gpt-image-1-5-medium`     |          $0.020 |             5 |
| GPT Image 1.5      | `gpt-image-1-5-high`       |          $0.110 |            23 |
| GPT Image 2        | `gpt-image-2-1k`           |          $0.030 |             7 |
| GPT Image 2        | `gpt-image-2-2k`           |          $0.050 |            11 |
| GPT Image 2        | `gpt-image-2-4k`           |          $0.080 |            17 |
| Seedream 4.5       | `seedream-4-5-basic-2k`    |         $0.0325 |             8 |
| Seedream 4.5       | `seedream-4-5-high-4k`     |         $0.0325 |             8 |
| Seedream 5 Lite    | `seedream-5-lite-basic-2k` |         $0.0275 |             7 |
| Seedream 5 Lite    | `seedream-5-lite-high-3k`  |         $0.0275 |             7 |
| Seedream 5 Lite    | `seedream-5-lite-ultra-4k` |         $0.0275 |             7 |
| Seedream 5 Pro     | `seedream-5-pro-basic-1k`  |          $0.035 |             8 |
| Seedream 5 Pro     | `seedream-5-pro-high-2k`   |          $0.070 |            15 |

Every product owns its own resolution/quality/aspect-ratio matrix; GPT Image 2 1K is a supported
paid cell. Output format and background are product-local request controls and do not change the
EzPic Credit charge. Do not use one model's successful task to approve another cell. The Kie adapter
creates image tasks through `/api/v1/jobs/createTask` and polls the server-derived
`/api/v1/jobs/recordInfo` URL. A successful local adapter contract or Workflow artifact does not
certify Provider behavior, output hosting, quality, or billed cost.

The original full-SKU paid verification record remains `NOT_COMPLETED`; removing the release gate
does not turn local checks into live provider evidence. Track private execution, cost/latency,
single-output behavior, output hosts, moderation, recovery, and quality as operational evidence.
Never expose raw Kie model IDs,
Provider identity, cost ceilings, key, status URLs, or route state in the public capability or UI.

The old OpenRouter Standard/Quality benchmark is retired and cannot provide Kie evidence. Keep
OpenRouter out of `MEDIA_ENABLED_PROVIDERS`. If historical attempts still need retrieval, put it
only in `MEDIA_RECOVERY_PROVIDERS`, retain the worker credential and legacy certification gate, and
remove that recovery configuration after the backlog is durably drained.

## 7. Smoke, load, and invariants

PR CI never calls paid providers. The protected `.github/workflows/provider-smoke.yml` validates all
20 Kie product/SKU cells, caps the allowlist at 20 invocations, and caps their aggregate catalog
Provider-cost ceiling at 1,072,500 USD micros. Every row is `image-to-image`, requests one output, and must match its
exact product/SKU matrix. Its route allowlist, invocation cap, expected-cost cap, and protected
schedule variables remain mandatory.

Direct paid Kie image smoke is `NOT_COMPLETED`. A valid live certification executor must bind an
authorized private asset to the existing quote-to-finalization pipeline; a direct Kie API call that
bypasses owner scope, remote URL policy, moderation, private storage, persisted attempts, EzPic
Credit settlement, and uncertain-submission recovery is invalid evidence. Keep
`PROVIDER_SMOKE_CONFIRM_LIVE=false` until the explicit protected run is authorized. A passing dry run
proves only SKU, route, and budget configuration, not a live Kie route.

Load tests require a dedicated staging-equivalent environment, mock Provider modes, disposable accounts, and an isolated PostgreSQL database. Supported modes are fast success, long-running, duplicate Webhook, dropped Webhook, uncertain submission, slow transfer, moderation rejection, and Provider failure.

```bash
LOAD_PROFILE=smoke pnpm load:media
LOAD_PROFILE=steady pnpm load:media
LOAD_PROFILE=peak pnpm load:media
LOAD_PROFILE=active-1000 LOAD_DURATION=5m pnpm load:media
REQUIRE_LOAD_SAMPLE=true pnpm verify:invariants
```

The verifier scopes job/outbox/latency checks to `INVARIANT_JOB_PREFIX` (`k6:` by default) so unrelated fixtures do not become load evidence. Use a unique prefix when retaining multiple load campaigns.

Acceptance thresholds are create API P95 below 800 ms and internal queue P95 below five seconds. After load, invariant verification must show one job per idempotency key, one terminal credit mutation per reservation, conserved account/lot/reservation balances, and no missing initial/Webhook Outbox record. A zero-traffic load run is not passing evidence; set `REQUIRE_LOAD_SAMPLE=true` for acceptance.

Remote load is blocked unless `ALLOW_REMOTE_LOAD_TARGET=true` and `LOAD_TARGET_CONFIRMATION` exactly equals the target origin. Never point load scripts or `TEST_DATABASE_URL` at production.

## 8. Replay, reconciliation, cleanup, and diagnostics

Use admin diagnostics and stored audit identifiers, not raw database edits. Safe actions are replaying a persisted event, retrying an idempotent stage, running reconciliation, disabling a model, reducing concurrency, or turning off generation. Each action needs an operator, reason, timestamp, aggregate ID, prior state, result, and correlation ID.

The EzPic growth operations panel is read-only and reuses these controls and media tables. Its
Provider/model/status/date filters and aggregate success, latency, cost, moderation, failure,
credit, repeat-edit, route, and kill-switch outputs must remain admin-only and prompt/URL/asset/job
ID free. See [the growth, SEO, and operations contract](../product/ezpic-growth-operations.md) for
metric definitions and the analytics consent/data-minimization boundary. Do not treat its local
browser event fixture as external analytics ingestion.

- Outbox: release an expired lease or replay a pending/dead-letter event only after the cause is fixed. Dedupe keys prevent duplicate side effects.
- Provider Webhook: replay the persisted verified event. Never fabricate or weaken signature verification.
- Uncertain submission: keep its reservation frozen, block user cancellation, and reconcile the same attempt; do not fail over while the Provider may have accepted it. If recovery reports `PROVIDER_RECOVERY_UNAVAILABLE`, restore the exact server-side Provider recovery configuration and inspect the audited attempt instead of submitting again; the job remains in manual reconciliation with its reservation active. After bounded automated recovery, an administrator must record evidence and decide `ACCEPTED` or `REJECTED`. `ACCEPTED` requires Provider-specific recovery identifiers/endpoints; `REJECTED` releases the full reservation and charges zero. Both actions are locked, idempotent, and audited.
- Finalization/transfer/moderation: retry the failed stage; do not create another paid submission.
- PaymentEvent: replay the verified persisted Stripe event after lease expiry/cause repair.
- Object cleanup: replay `MEDIA_OBJECT_DELETE` or `MEDIA_MULTIPART_ABORT`. Object-not-found and `NoSuchUpload` are idempotent success conditions.

### Stripe reconciliation diagnostics

The admin diagnostics response exposes a bounded, redacted `stripeReconciliation` summary:

- `checkpoint` reports Provider, status, stage, processed page and failure counts, cutoff, last attempt/completion, the stable last error code, and the derived `hasCursor` and `leaseActive` flags.
- `issues.openCount` reports the complete number of open needs-review records. `issues.items` contains at most 25 recent records and only code, entity type, Provider object ID, stage, occurrence count, and first/last seen timestamps.
- `historicalRefunds.needsReviewCount` counts legacy `stripe-refund:<refund-id>:<period-id>` refund-ledger groups whose lifecycle is missing, non-succeeded, not finalized, or accounts for fewer credits than the immutable refund ledger. A lifecycle can legitimately finalize more credits than it writes to the ledger when future ungranted annual periods are reduced in place before they become grants. `missingLifecycleCount` is the missing-lifecycle subset. `items` contains at most 25 recent groups and only a stable reason, refund ID/status, ledger-entry/credit totals, lifecycle finalized-credit evidence, and first/last ledger timestamps. Projection-only contamination has no immutable refund-ledger group, so it appears through the open reconciliation issue after the affected refund is observed rather than in this historical-ledger list.

The response never exposes a reconciliation cursor, lease token, issue details, raw Provider error, Stripe envelope, or credit-ledger metadata. Treat `hasCursor` and `leaseActive` as operational hints; PostgreSQL checkpoint and lifecycle rows remain authoritative.

### Legacy Stripe refund forward repair

The historical refund diagnostic is a detector, not permission for an automatic repair. It exists because an older processor could apply a refund ledger mutation or mark future ungranted annual periods as refunded before a refund reached final `SUCCEEDED` state. Never infer the current refund state from the legacy ledger reference, and never update/delete an immutable ledger row. Before accepting any refund fact—including `PENDING`, `REQUIRES_ACTION`, `FAILED`, or `CANCELED`—the reducer compares the whole charge's actual `refundedCredits` projection with the sum finalized by authenticated `SUCCEEDED` refund lifecycles and also checks unsupported legacy refund-ledger evidence. Any excess fails closed with `STRIPE_LEGACY_REFUND_REPAIR_REQUIRED` instead of being reported as processed. Webhook processing dead-letters that event with the stable code; reconciliation persists the observed lifecycle, records a needs-review issue, and continues its bounded sweep. Do not replay the event until the whole charge has completed the forward-repair workflow below, because polluted cumulative period totals can otherwise hide an invalid early reversal or under-revoke a later legitimate refund.

Use a read-only database role (preferably against a current replica or restored incident snapshot) when the bounded admin list is insufficient:

```sql
WITH legacy_refund AS (
  SELECT split_part(entry."referenceKey", ':', 2) AS "providerRefundId",
         COUNT(*)::bigint AS "ledgerEntryCount",
         SUM(entry."amount")::bigint AS "ledgerCredits",
         MIN(entry."createdAt") AS "firstLedgerAt",
         MAX(entry."createdAt") AS "lastLedgerAt"
  FROM "credit_ledger_entry" entry
  WHERE entry."type" = 'REFUND'
    AND entry."referenceKey" LIKE 'stripe-refund:%'
    AND entry."referenceKey" ~ '^stripe-refund:re_[A-Za-z0-9_-]+:[^:]+$'
  GROUP BY split_part(entry."referenceKey", ':', 2)
)
SELECT legacy."providerRefundId",
       refund."status"::text AS "lifecycleStatus",
       legacy."ledgerEntryCount",
       legacy."ledgerCredits",
       refund."finalizedCredits",
       refund."creditsFinalizedAt",
       legacy."firstLedgerAt",
       legacy."lastLedgerAt"
FROM legacy_refund legacy
LEFT JOIN "stripe_refund" refund
  ON refund."provider" = 'stripe'
 AND refund."providerRefundId" = legacy."providerRefundId"
WHERE refund."id" IS NULL
   OR refund."status" <> 'SUCCEEDED'
   OR refund."creditsFinalizedAt" IS NULL
   OR refund."finalizedCredits" < legacy."ledgerCredits"
ORDER BY legacy."lastLedgerAt" DESC,
         legacy."providerRefundId" DESC;
```

For every reported refund ID:

1. Open an incident/change record with environment, refund ID, charge/invoice, account owner, two distinct administrators, and database snapshot reference. If exposure is ongoing, disable billing mutations before investigation.
2. Run a bounded Stripe reconciliation sweep to persist Stripe's current refund lifecycle. Confirm the sweep checkpoint completed and that the exact open issue key is `stripe:REFUND:<refund-id>:STRIPE_LEGACY_REFUND_REPAIR_REQUIRED`; do not create a `StripeRefund` or issue row by hand. This code is an intentional freeze, not a retryable Provider outage.
3. Verify the current Stripe refund status and cumulative successful refund amount for the whole charge, then compare the normalized lifecycle, every charge-bound billing period, the total `refundedCredits` projection, the sum of finalized successful refund credits, immutable refund ledger entries, credit lots, active reservations, and account debt. Include future ungranted annual periods; they may carry a refund projection without a Grant or refund-ledger row. A dashboard screenshot alone is not sufficient evidence. Record the exact `lastProviderChangeId`, legacy ledger credit total, complete period projection, and database snapshot used for approval.
4. If the refund is `PENDING` or `REQUIRES_ACTION`, the repair service rejects approval. Keep the issue open and re-evaluate after Stripe reaches a terminal result. If ownership, charge binding, amount, account, or Provider state is ambiguous, leave the issue open and escalate.
5. Choose only the action supported by the verified terminal state:
   - `CONFIRM_SUCCEEDED` is allowed only when Stripe is `SUCCEEDED` and the existing full-charge projection is the correct final credit result. It records the complete projected credit total—including future ungranted annual periods—as finalization evidence without appending another refund mutation.
   - `COMPENSATE_FAILED_OR_CANCELED` is allowed only when Stripe is `FAILED` or `CANCELED`. It appends idempotent grant/debt-repayment compensation only for credits represented by immutable legacy refund entries, restores every affected billing-period projection in the same transaction, and immediately expires any restored lot whose original period has ended. Future ungranted periods are restored without fabricating a Grant.
   - A succeeded but incorrectly sized legacy reversal is not repaired by either action. Keep it open and require a separately designed, reviewed forward repair.
   - Multiple refund IDs, multiple invoice/owner/account bindings, or any projection that cannot be attributed to one exact charge snapshot fails closed and requires a separately reviewed repair design.
6. Administrator A calls `POST /api/admin/payments/stripe-refund-repairs/approve` with `providerRefundId`, the exact `issueKey`, `action`, `expectedLastProviderChangeId`, decimal-string `expectedCredits`, a stable `approvalKey`, and a 10-500 character reason. `expectedCredits` is the immutable legacy refund-ledger total, not necessarily the larger full annual projection; both values must be recorded in the incident. The server derives the administrator from the authenticated session and stores an immutable authority containing the lifecycle status/time, the legacy ledger total, a fingerprint over the complete charge/owner/account/invoice/period projection, the issue, reason, and actor. An active unresolved revocation reservation blocks failed/canceled compensation approval. If that exact charge snapshot changes before execution, application rejects the stale authority; re-investigate and create a new approval against the new fingerprint. The prior immutable authority remains evidence and cannot be reused or edited.
7. Administrator B, using a different user ID, calls `POST /api/admin/payments/stripe-refund-repairs/apply` with the approved `approvalKey`, a stable `idempotencyKey`, and a 10-500 character execution reason. The transaction re-locks the refund/charge, revalidates the complete lifecycle and ledger snapshot, applies the authorized action, resolves only the bound open issue, and inserts an immutable receipt and audit log. Reusing an operation key with another approval, actor, or reason is an idempotency conflict.
8. Retain the authority and receipt IDs in the incident. PostgreSQL rejects update/delete of either record and restricts their refund/issue foreign keys. Never bypass the endpoints with direct account, lot, billing-period, issue, authority, receipt, or ledger SQL.
9. Re-run reconciliation and admin diagnostics, replay any now-unblocked persisted event, and verify ledger/account/lot/reservation invariants. Confirm the operation replay returns the same receipt and that later legitimate refunds on the charge no longer inherit the legacy pollution. This local mechanism is not production evidence until exercised under the approved staging/Stripe test-mode runbook.

### Historical Purchase ownership validation

The `purchase_exactly_one_owner` CHECK is deliberately installed `NOT VALID`: it protects new writes without guessing how to repair older zero-owner or dual-owner rows. A Prisma schema diff cannot prove that historical rows satisfy it. Use a read-only role to list only safe diagnostic fields:

```sql
SELECT purchase."id" AS "purchaseId",
       (purchase."userId" IS NOT NULL) AS "hasUser",
       (purchase."organizationId" IS NOT NULL) AS "hasOrganization",
       purchase."type"::text AS "type",
       purchase."status"
FROM "purchase" purchase
WHERE num_nonnulls(purchase."organizationId", purchase."userId") <> 1
ORDER BY purchase."updatedAt" DESC, purchase."id" DESC;
```

Do not include `customerId`, actual owner IDs, Stripe payloads, or secrets in the diagnostic output. For every row, verify internal membership/audit evidence and the current Stripe customer/subscription with a second approver. Do not infer ownership from whichever nullable field happens to be populated. Apply an approved ownership repair as a separate audited, backed-up change; then prove the query returns zero rows in staging and production before running:

```sql
ALTER TABLE "purchase"
  VALIDATE CONSTRAINT "purchase_exactly_one_owner";
```

An unresolved row blocks constraint validation and remains an explicit data-quality incident; it is not permission to drop or weaken the constraint.

If invariants fail, disable generation and billing mutations, preserve the database and logs, capture verifier output, and escalate. Do not compensate with ad-hoc balance updates.

## 9. Secret rotation

Rotate one integration at a time in staging, then production. Use overlap where the provider supports multiple keys. Update the secret manager and worker/app deployments, verify health/smoke, revoke the old secret, and record completion. Webhook secret rotation must account for in-flight deliveries; keep old verification material only for the documented overlap window. Rotate database/storage credentials by creating a new least-privilege identity before revoking the old one.

Immediately rotate any secret suspected of exposure. Search logs/artifacts and Provider consoles for use, revoke sessions/tokens, and preserve evidence. Never paste secret values into tickets or Sentry.

## 10. Incident triage

1. Declare severity, incident lead, affected environment, first bad deployment, and correlation IDs.
2. Protect money/data first: disable billing or generation as needed; reduce queue limits for overload.
3. Check API error rate and latency, PostgreSQL health/locks, Workflow instances and Container executions, Outbox backlog/dead letters, provider status/cost, transfer throughput, moderation, and storage.
4. Distinguish delayed work from lost work using PostgreSQL job/event/outbox records. Do not infer success from Provider dashboards alone.
5. Prefer bounded replay/reconciliation and runtime kill switches. Roll back app code only to a schema-compatible release.
6. Verify recovery with fresh requests, worker drain, invariants, and external dashboards. Monitor at least one full reconciliation interval.
7. Document impact, cost/refund exposure, timeline, root cause, remediation, and tests/alerts added.

The deterministic production-build browser suite currently passes 11 SaaS checks and five
marketing checks with no skips, including root edit-session creation, a second edit, and a branch
from an older successful version. Live readiness remains blocked until credentials/accounts exist
and recorded checks pass for Workflow/Container deploy, each enabled payment Webhook, each enabled AI Provider,
Sightengine, private S3/R2 streaming/multipart, Sentry ingestion/alerts, and staging load. Stripe
Webhook evidence is required only where historical Stripe subscriptions are maintained. Local
browser tests, mocks, contracts, PostgreSQL integration tests, production builds, and a dry-run
Provider smoke must be reported separately from those live checks.
