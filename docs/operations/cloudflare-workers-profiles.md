# Workers and hybrid deployment profiles

`EZPIC_DEPLOYMENT_PROFILE=workers` is the default prepared deployment. The website uses
OpenNext on Workers, Workflows orchestrates tasks, and private service entrypoints execute
lightweight control and eligible streaming transfers with request-owned database resources.
Guarded Durable Objects retain buffered work and maintenance. This profile has no Container resource.

The execution structure below includes the October 22 local implementation. The historical
cutover evidence does not establish that these new entrypoints or bindings are deployed.

The production cutover completed on September 11, 2026. See
[current production status](cloudflare-production-status.md) and the
[deployment evidence](evidence/cloudflare-workers-deployment-2026-09-11.md) for the active
versions and verification limits at cutover. The operator enabled PayPal Sandbox and Waffo Test
on the existing production Workers on September 12. Use `.env.production.local` and the active
Worker deployment to confirm current controls before changing billing to live collection.

If a payment provider cannot reach the custom domain, `PAYMENT_WEBHOOK_INGRESS_ORIGIN` may name
the same website Worker's exact HTTPS `workers.dev` origin. Preparation enables that address;
only `POST /api/webhooks/payments` is forwarded to the existing verifier. Other routes stay closed.

`EZPIC_DEPLOYMENT_PROFILE=hybrid` keeps the same Workers website and request-owned control/streaming
entrypoints, retaining the existing jobs Container with Sharp for buffered work and maintenance.
Both profiles use PostgreSQL as business truth and private R2 for assets. The original profile
cutover added no business schema migration; the later image changes require the nullable callback
field and private owner-storage-fence migrations documented in
[the one-second budget](generation-one-second-budget-2026-10-22.md). Keep
`MEDIA_STORAGE_FRESH_READ_ENABLED=false` until all quota writers support the fence and old code
has drained; enabling the new isolation path is a separate second rollout phase.
Keep `MEDIA_SETTLEMENT_FRESH_READ_ENABLED=false` until every output-binding writer supports the
conditional job write fence and incompatible instances have drained. Its narrow CREDITS settlement
transaction locks the account, job and outputs before reading current evidence; IMAGE_PASS retains
Serializable. This switch is independent of the storage and login-grant switches. Disable it and
drain its transactions before rolling back binding writers; no additional schema migration is needed.

| Boundary            | workers                                                           | hybrid                                                                       |
| ------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Website             | Workers + OpenNext + Images                                       | Workers + OpenNext + Images                                                  |
| Jobs                | Service entrypoints; WorkerJobs for buffered work and maintenance | Service entrypoints; JobsContainer + Sharp for buffered work and maintenance |
| Orchestration       | Workflows                                                         | Workflows                                                                    |
| Database access     | Request-owned PostgreSQL connection pools via Hyperdrive          | Hyperdrive for website/service entrypoints; direct PostgreSQL for Container  |
| Default preparation | No Docker build                                                   | Docker required for jobs build                                               |

## Configuration and preparation

For Cloudflare Git builds triggered by `main` pushes, use the
[automatic production deployment configuration](cloudflare-automatic-deployment.md). It connects
the existing website and jobs Workers to the same repository and production branch.

Keep target values in ignored `.env.production.local` or `.env.staging.local`. Set the profile,
`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_HYPERDRIVE_ID`, and `CLOUDFLARE_WEB_CACHE_BUCKET`. The cache
bucket must be separate from `MEDIA_BUCKET_NAME`. These identifiers do not provision resources.

Provision Hyperdrive against the existing application database with verified TLS and disabled
query caching: credits, leases and authorization must read current PostgreSQL state. Configure
the origin database credentials in Hyperdrive; they are not copied into Workers secrets. The
generated runtime marker `EZPIC_DATABASE_BINDING=hyperdrive` enables binding-aware readiness
validation. Both wrappers require the actual binding before invoking business code.

The hybrid jobs Container still requires its verified-TLS `DATABASE_URL`. The local origin
credential also remains necessary for separately authorized migrations. Never disable TLS to
make a connection work, and apply migrations before deploying code, not at process startup.

The website binding `IMAGES` and Workers jobs binding `IMAGES` must be enabled in the Cloudflare
account. Images storage is unnecessary; image bytes enter the binding privately and transformed
bytes return to R2. Keep all existing provider, moderation, mail, payment and storage credentials
server-only. Preparation keeps the existing generation and billing gates.

Production identities:

- Website: `ezimageai-site-production` in both profiles, on `https://ezimageai.com`.
- Workers jobs: `ezpic-workflows-workers-production`, Workflow `ezpic-jobs-workers-production`.
- Hybrid jobs: existing `ezpic-workflows-production` and `ezpic-jobs-production`.

Use the selected jobs Worker's `https://<name>.<account-subdomain>.workers.dev/internal/dispatch`
as `WORKFLOWS_DISPATCH_URL`, with the same random secret of at least 32 characters on both sides.
Preparation rejects an endpoint belonging to the other profile. Staging uses separate names
ending in `-staging`, a separate database and buckets, and its own public origin.

```bash
pnpm cloudflare:prepare production
pnpm cloudflare:web:build
pnpm cloudflare:jobs:build
# Additionally for hybrid:
pnpm workflows:build:ci
```

Preparation emits `website.json`, `workflows.json`, their `.secrets.json` files and a public-only
`public-build.env` under `.wrangler/deploy/production/<profile>/`. Build with the intended
allowlisted `NEXT_PUBLIC_` values from that file; they are fixed at build time. A later secret
update cannot change already-rendered public values. The build command strips OpenNext's
embedded `.env` fallback before final bundling so server secrets only come from Worker secrets.
Do not invoke the underlying OpenNext build CLI directly, bypassing that cleanup.

Keep the website's `keep_names: false` Wrangler setting. `next-themes` serializes its
initializer into standalone browser JavaScript; function-name instrumentation inserts a
server-only helper into that script and breaks the initial light/dark theme. The artifact
smoke test executes the rendered initializer and verifies a stored dark-theme preference.

Use Linux/WSL or Linux CI for OpenNext artifact builds. Native Windows Next compilation works,
but OpenNext's copied pnpm junctions can fail during final bundling. The existing standalone
website rollback is preserved via `cloudflare:web:build:legacy` and `cloudflare:prepare:legacy`.

Only after deployment is separately authorized, deploy the generated jobs config and then the
website config with their corresponding `--secrets-file`. The generated configuration already
selects a target; do not add `--env`. No preparation or build command deploys a service.

When using Wrangler directly to deploy OpenNext, populate the build's initial remote R2 cache
with `opennextjs-cloudflare populateCache remote --config <generated-website-config>` before
serving that build. Run it from `apps/saas` with the same build output and prepared target.
This is a remote cache write, not a website deployment. The cache utility also constructs a
local platform proxy; if Hyperdrive local validation requires a connection string, use a
process-local `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` such as
`postgresql://build:build@127.0.0.1:1/build_only`. Cache population does not query PostgreSQL.
Never copy the production origin password into a build environment or persisted local binding.

## Runtime and security boundaries

The website checks the canonical hostname and HTTPS policy before serving its public metadata shortcuts.
The build copies the two sitemaps, robots.txt, icon.png and the PNG at `/opengraph-image`
from the matching Next prerender output into Static Assets.
Keep those paths Worker-first in both deployment profiles. The exact analytics policy GET uses the current
request's privacy signals and retains private, no-store caching. That response can also carry
`X-Ezpic-Defer-Guest-Upload: 1` when the platform country excludes new guest trials. Keep this
hint in page memory only. It delays speculative file hashing and the upload challenge while
the normal photo capability request checks current switches and trial eligibility. An
account-only selection stays local without issuing a guest cookie. Paid templates keep
their separate upload capability request. All uploads still need the challenge, full file
digest and signed identity. Never use this hint for admission or analytics.

For an eligible new trial, the existing photo capability check reads the current
minute and hour upload counters in the same statement. A full window adds
`X-Ezpic-Upload-Retry-After` to the uncached response. It contains only a wait of
1 to 3,600 seconds. The client keeps the selection local and restores Generate
when the wait ends. Only a user action starts the deferred upload. An existing
receipt or an interrupted upload still uses its original identity. The hint
does not change the policy version or reserve capacity. A concurrent upload
can still fill the window before the locked limit check and cause a 429.

Exact GET and HEAD requests to `/api/health` run the shared Hono liveness handler with
correlation and CORS middleware before application bindings. The direct `/api/ready` handler
checks configuration, database, storage, Workflows and launch controls on every call. Only
a verified administrator with a fresh session can see individual results. All responses
are private and uncached. Anonymous requests for root environment files,
`service_account.json` and the unused XML-RPC endpoint receive an uncached 404.
Keep credentialed requests, router navigations and Next actions on their existing routes.

The build renders anonymous `/` and `/create` documents in workerd with outbound network access
blocked. Each path has four languages, three consent states and three crawler variants.
The build also renders each public Showcase example for English with undecided consent,
once per crawler variant. Only an exact `/create?example=` key from `SHOWCASE_ITEMS`
can use its own prefilled document. Other languages and consent choices for examples use SSR.
The Worker
reads this deployment's ASSETS directly after checking the canonical origin, `WEBSITE_VERSION`,
request and response headers. Each page has its own preload headers. Internal document paths
return 404 to the public. A normal reload uses the same version. Missing or invalid assets
fall back to bounded SSR. Never cache a visitor's rendered response. The only additional
parameters are a single optional `lang` and the campaign fields in `campaignKey` in
`apps/saas/cloudflare/public-edge.ts`. Campaign values stay in the browser URL for
attribution and are excluded from the asset request and HTML. Browser prefetch requires
a document navigation accepting HTML. An isolated `If-Modified-Since` receives a fresh
200 because editor HTML has no last-modified validator. All Better Auth cookies, including
a guest session, private or mode parameters, ETags and Next.js router requests bypass built documents.
The opaque `__Host-ezpic_guest` browser identifier alone can use the public document.
It never reaches ASSETS. Trial, upload and submission APIs still verify the browser on each request.
Browsers receive `private, no-store`. A different build origin requires rebuilding the pages.

Node fetch sends `Sec-Fetch-Mode: cors` even on a plain server request. The bare
`/` and `/create` URLs can serve the same built HTML for that mode with an exact
`Accept` of `*/*` or `text/html`. Any query, cookie, Origin, browser fetch metadata,
purpose or X-Requested-With header excludes this case. All existing authorization,
router and asset checks apply. The response grants no cross-origin access.
After a website deployment the release script checks both static editors with a plain
HTTPS GET, including private, no-store headers and no cookies. It also checks dynamic
Docs and both liveness endpoints.

The standalone examples gallery uses document links to the selected editor, so an
eligible click can use the built example and opening the gallery starts no editor requests.
Docs fetches links only on click. Links to `/` and `/create` use document navigation
so eligible visitors can open the built pages without a router request.
Login and signup links fetch the next form on click. Initial auth form documents without
credentials hydrate the empty session at timestamp zero. An incoming session or OAuth cookie,
authorization header or router navigation keeps the live lookup. Successful login still
fetches the current session before returning to the editor.

The exact email and social sign-in, One Tap and profile update POSTs share the same Hono
authentication boundary as website routes. Keep OAuth redirects and verification links on
the website. A guest handoff checks the existing token, owner, source session, campaign,
state and expiry in one query. Issuing a new trial still requires live eligibility.
Portrait pack status and open RPCs reuse the request database pool and keep purchase
verification, per-subject locking and idempotent trial receipts.

Check account setup before loading editor balances or recent jobs. The dynamic onboarding
page uses the same request-owned reader for the member session and redirects unsigned
or anonymous users before hydration. Save the name and completion flag together, then
load the validated return path with a fresh session. Keep draft parameters intact.

Workers pack the three disabled local test switches and the four `MEDIA_ALERT_*` settings
in `EZPIC_LAUNCH_CONTROLS` for readiness. Set each source value in the deployment environment.
The launcher rejects enabled test switches. Missing alert settings keep `/api/ready` at 503.
The `readiness.configuration.failed` and `readiness.launch.failed` logs identify only a
fixed category or an allowlisted field. The public response omits configuration details.

New image dispatch, targeted event, verification and generation polling Workflows request
`apac-se` placement near the PostgreSQL primary in Singapore. Cloudflare treats this as a
preference. Revisit `imageWorkflowRegion` in `apps/workflows/src/dispatch.ts` if the primary
moves. Placement leaves instance IDs, replay, the public site and scheduled batches unchanged.

The editor ships its public model choices locally. The server checks current switches, price,
identity and authorization on upload or admission as applicable. The exact editor route map
uses the same Hono and oRPC handlers before OpenNext. Disable public anonymous sign-in.
Only an approved upload can start the private guest session. Keep the raw upload request ID
through status checks, and the submission key through retries. Older clients must reload.
For the nine migrations, coordinated release and measurements, see
[image generation and Worker CPU](evidence/image-generation-worker-cpu-2026-12-12.md).

The browser lock serializes guest upload admission. One statement checks outstanding
uploads and charges the rate limits only for a new request. A separate transaction
reserves storage. If that step is interrupted, a retry uses the original upload and
retention deadlines. A status probe for an expired slot with no session returns 410
so the browser asks for a new selection without sending the file again. Storage
admission rechecks the database clock after waiting for its lock.

With `MEDIA_JOB_EVENTS_ENABLED=true` and the binding present, a pending guest upload or
signed-in temporary image can open one short internal WebSocket per status request
after its authorized database read. The existing Durable
Object namespace uses a separate `guest-review:` name per asset. The job Worker closes
listeners after a terminal input review commits. A recent wake can also end the handshake
early. Neither path carries a decision, a URL or credentials. The website reads PostgreSQL
again and the draft transaction checks the current approval under lock. The website owns
the deadline outside a transaction. A guest listener schedules at most six reads over
ten seconds, including the initial read and two-second recovery checks. A wake during
the final pending read permits one immediate recheck of the same upload. It cannot
restart the wait. Without a listener a guest request retains its three-second budget.
A signed-in request without a listener returns the initial status.

Signed-in temporary references allow one second for a cold listener within the ten-second
wait. Guest listeners and publishers retain a 500 ms connection budget. Signed-in safety
reads run every two seconds, or every five seconds for receipts at least twenty seconds old.
The schedule starts with the wait, skips missed slots and keeps the last slot even when
earlier reads take time. A wake
during the last pending read can trigger one final read. Recheck the same session and
registered owner before disclosing a new decision. The editor still accepts Generate
while pending. The job's own progress remains independent. Disconnect cancels the wait
and late socket upgrades close immediately. This wake needs no new binding, alarm,
durable write or public route.

The signed-in editor checks the unread count and whether the owner has purchases or jobs with
its opening balance. Only a proven absence of personal jobs seeds an empty recent queue.
The queue reads and follows progress near the viewport, independently of the active result.
On desktop, the same query can also supply the current video switches and the subscription
already selected for storage limits. Seed only the owner's link availability and any pricing
expiry. A mobile hint defers this check until the menu opens. Device hints cannot grant access.
Recheck after payment changes and at video admission. Bad video pricing can hide the link
without losing the image balance. Skip the initial order request only for a confirmed empty
account. Authorize organization orders independently. Check the selected subscription and fetch
all credit pack choices in one request when the user opens the corresponding panel. Recheck price
and entitlement on the server when the user acts. Never share a customer's responses between requests.

The same exact route map handles anonymous traffic, consented events and authenticated
consent updates. Preserve origin, credential, body size, bot and privacy checks. Each page
counter or observation uses a single parameterized statement for admission and recording.
The request pool can execute these two statements without initializing Prisma. The account
analytics permission update locks the registered user and writes only a changed deadline,
including withdrawal, through the same request pool. Never replay
a failed write through another driver. Session and business mutations keep their existing
authentication and transaction boundaries.

Each application request enters its bindings once and owns its lazy database pool. Streams
that can still perform application work restore that request's context on reads and cancellation.
Serialized JSON from direct handlers and authorized private originals release the pool independently
of the downstream transfer. Registered deferred work and its descendants always drain first.
Each jobs invocation owns its pool too.

The request's native media reader exposes only R2 `head` and `get`. On the website, only the
exact POSTs for guest upload, signed-in temporary references and the Kie result callback can
use the separate image writer. Callback verification and an approved receipt still precede
archive capture. Private job execution also enables the writer. A read-only scope cannot use
S3 to substitute for a missing write capability. The Node execution profile and explicitly
enabled writers without an R2 binding retain their conditional S3 path.
The shared AsyncLocalStorage context spans OpenNext bundle copies; an unscoped Workers query
fails instead of opening a Node singleton. Local Node development retains the normal client.

`pnpm --filter @repo/database generate` emits separate Node and Workers Prisma clients from the
same schema. The `workerd` condition selects the official edge runtime and its precompiled WASM
query compiler. Keep generated files ignored and regenerate them during builds. This changes
runtime artifacts only; it adds no tables or migrations.

New normal execution uses these private service bindings in both profiles:

| Binding / entrypoint                 | Work                                                                                                                          | Application-wide count cap |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `JOBS_CONTROL` / `ControlExecutor`   | Ordinary verification, asynchronous submissions, result queries, exact event preparation and settlement                       | None                       |
| `JOBS_TRANSFER` / `TransferExecutor` | Known-length ordinary URL images up to the existing 25 MiB business limit, without transforms or persisted multipart recovery | None                       |

Both bindings target the selected jobs script, with their explicit named entrypoint. Each request
verifies the signed envelope, strict task classification and receipt, and owns its database client.
Provider processing no longer occupies a shared four-request application queue. Platform capacity,
database capacity and real provider quotas remain external limits that need separate measurement.

The retired provider-wide application capacity mutex is also absent from normal image, video and
template claims. Independent first successful reviews share the incident lock under narrow immutable
evidence guards; failure and historical-review paths retain exclusive locking. Per-job/attempt,
owner, financial and actual budget constraints remain authoritative.

Transfer admission projects bounded remote URLs in SQL before any legacy envelope/Base64 can enter
the request. It checks actual response headers and existing transfer state before claiming resources.
The source and private conditional PUT stream with backpressure; SHA256/length/magic validation
completes before database completion. An explicit typed exclusion, before new transfer work, may
route the identical task, receipt and attempt to the guarded heavy executor. Network failure or timeout
never authorizes an automatic runtime switch or repeated provider submission.

The `JOBS_EXECUTOR` namespace keeps three independent guarded slots, one per class.
`jobs-primary` handles buffered transfers and guest transformations, `jobs-maintenance` handles
recovery and `jobs-cleanup` handles deletion and expiry. Keep `JOBS_CONTROL` and `JOBS_TRANSFER`
bound. Classification lives in `packages/jobs/src/orchestration/worker-executors.ts`.
Unreviewed adapters stay guarded. Inline Outbox children stay within the parent's slot.
Invalid cross-lane execution cannot acknowledge the event. Hybrid uses the private Node
executor for guarded work with the same signed request and receipt contract.

Different service entrypoints and DO names do not guarantee separate 128 MB isolates. Bounded
streaming removes full-image buffers; full-chain concurrent tests must still include database
clients, request state and runtime baseline memory. Business execution rights remain in PostgreSQL
leases, immutable ledgers, uncertainty gates, Outbox acknowledgment and recovery. Durable recovery
does not depend on a request or `waitUntil` staying alive indefinitely.

`job.executor` logs include executor name, task/run identity, busy or completed phase, capacity and
elapsed admitted execution time. They exclude payloads, prompts, URLs and credentials. Use busy rate,
execution duration and database/provider limits to assess capacity. Local simultaneous-admission
tests establish routing and removal of the old count queue; only completed end-to-end runs establish
local generation capacity. Neither establishes production capacity, Cloudflare memory headroom, or
the account's actual bill. Record all failed and incomplete requests in a 50-user run's denominator.

Each image stage delivers only its committed Outbox event IDs. An empty continuation
ends that branch. The Workflow and direct wakes both use `media-execute-event` to claim
the event and run its control child in one request. Transfers and buffered children run
in their classified executor after the claim. Pending work keeps its receipt, task ID
and next query time. A lost response can recover a committed result, never repeat a paid
submission. Deploy the same signed execution contract to all callers and receivers.

The database sets due times. A verified callback can wake the current phase owner after
lease release. A pending image review keeps the original polling continuation. When an
input callback makes a bound SeeAPI query due, PostgreSQL sets the callback and due times
to the same instant. If that query still reports processing, the next query waits at least
one second or the longer Retry-After. Subsequent checks use the normal five-second floor.
Duplicate callbacks cannot reset the stored deadline. Signed
direct reviews query the same task after at least two seconds and then at least one
second, respecting a longer Retry-After. Visible active jobs keep a recovery poll every
two seconds for signed-in owners and every 2.5 seconds for guests. When an image subscription
already has an authorized snapshot, the ready handshake reads the durable cursor. Send
the first heartbeat five seconds later. A new hint still requests authorization immediately.
Keep the initial heartbeat for subscriptions without that snapshot. Recent images and
open history share a five-second progress check per account, reusing fresh authorized
detail reads before requesting remaining IDs in groups of up to 50. An expired session
clears that owner's lists and stops polling until a new authorized read.

In both profiles, a new approval gives the hub one in-memory hint for the first
account preview. An inline GET with the matching asset may open the source before
its live access check. HEAD never consumes the hint. A replay cannot renew it.
After that first read or hub eviction, and on downloads, check access and look
for the exact private original before opening a source. Check live access after
setup in all cases, canceling any stream on revocation. Preview can precede
archival and settlement. The hint grants no access and stores no image bytes.

The Worker reads the bounded supplier prefix once. It holds the remaining stream until
authorization and forwards the inspected bytes on demand. A timeout while waiting
invalidates the held prefix. Enforce both the declared length, when present, and the
actual byte limit. Background hashing, review conversion and watermarks use the same
inspected reader without routing a Worker download through Node streams. Reference
uploads and streamed private writes forward up to 256 KiB at a time under backpressure,
withholding the final byte until EOF, size, format and any expected SHA-256 are verified.

The job Worker and website use the job hub's native RPC methods. Job subscriptions and
the separate private guest upload wake use fetch. The hybrid Node receiver uses signed HTTP to
contact the Worker. A concurrent guest GET can reuse a bounded watermarked render
while callback import is running. Never persist preview pixels in the hub. Only a
matching approved receipt and a fresh authorization can release a copy. HEAD and
status reads cannot request pixels. After archival use the same private watermarked
object. On an R2 read failure verify the derivative's full digest and size before
serving any replacement. Large or unshared renders keep their existing byte limits.

A minute probe checks for due recovery and cleanup. Every fifth minute it also checks
guest safety and expiry. Every fifteenth minute it includes uploads. Missing, invalid,
failed or timed-out probes run the full schedule for that minute. The three-second deadline
stays inside the five-second lookahead. Check `scheduled.probe.failed` and
`scheduled.probe.timeout` before attributing a full scan to actual pending work.
Apply `20261217032500_guest_cleanup_due` outside a transaction. Its concurrent partial
index skips paused ordinary images. The existing full retention index still covers resumed
cleanup. Anonymous session expiry uses the UTC timestamp stored by the auth adapter.
Maintenance finishes with
an Outbox pass. Cleanup drains its own events when due or after any write, failure,
retry or missing idle receipt. The isolated idle-day test counted 1,440 probes,
48 maintenance Workflows and 96 executor calls including the hourly financial tasks
and their closing scans. Video recovery runs independently.

Subscription reconciliation dispatches the next Stripe page directly when present.
Its result must omit the Workflow's reserved `continuation` field, including a null value.
Payment failures retain their normal retry behavior.

`media.task.started` records an admitted start, including nested work. It omits payloads.
Only the first poll tick and execution attempt carry the initial due-to-start measurement.
Later ticks retain correlation identifiers without counting scheduled sleeps as dispatch delay.

Both Worker configs require `global_fetch_strictly_public`. The media adapter uses native global
fetch, exact server-owned host allowlists, A/AAAA validation and per-hop manual redirect checks.
The platform blocks private-network destinations at connection time, including DNS rebinding
after preflight. Do not replace global fetch with a VPC or service-binding fetch. Node retains
its pinned HTTPS transport. The two implementations provide platform-appropriate SSRF controls;
the Workers path does not claim application-level IP pinning. Each retains byte caps, deadlines,
bounded multipart buffers and cancellation. See the dedicated local workerd smoke test.

## Images limits and costs

The Images adapter accepts JPEG, PNG and WebP with at most 20,000,000 input bytes, a 12,000-pixel
maximum side and 100 million total pixels. Sharp retains the existing 25 MiB/16,384-pixel bounds.
Oversize, invalid and mismatched images fail explicitly; no unwatermarked original is returned,
and no automatic Container fallback occurs. These are processing limits; existing storage and
admission caps still apply. The branded watermark uses bundled PNG layers with proportional
text so no public font or source-image URL is required.

Images is separately metered from Workers. The published Images Free allowance is 5,000 unique
transformations monthly; Paid includes the first 5,000, then charges $0.50 per 1,000. Free overage
blocks new transformations. Binding `.info()` is free. Check the account's Images plan and
actual binding usage before relying on those quotas; composite operations, retries and other
uses can affect billed transformations. This is not a promise of 5,000 completed generation jobs.
Store transformed output once in R2 to avoid processing again for ordinary image views.

Sources: [Images pricing](https://developers.cloudflare.com/images/pricing/),
[Images bindings](https://developers.cloudflare.com/images/transform-images/bindings/),
[strict public fetch](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public).

## Cutover and rollback

1. Disable new generation and upload admission at the existing feature gates. Let the current
   executor finish active uploads, generations, finalizations and pending Outbox work. Leave
   accepted or uncertain provider submissions reserved until existing recovery settles them.
2. Verify old Workflows, leases, multipart transfers and recoverable events are drained. Stop
   the old scheduled maintenance before enabling the new scheduler. Two schedulers must not
   remain active against the same production database during an ordinary profile switch.
3. Deploy the selected job Worker with its own identity, then the website with the matching
   dispatch URL. Verify the bindings and signed dispatch before reopening generation.
4. Verify login/session cookies, a private upload, an actual image transformation, storage,
   generation callback/polling, failure recovery and credits. Then restore feature gates.

The image editor, website API, job Worker and hybrid Node receiver form a single release.
Apply the nine migrations and check their indexes and privileges as described in the
[image generation record](evidence/image-generation-worker-cpu-2026-12-12.md).
Drain old dispatch and guest eligibility intents, output transfers without a validated
envelope, pending handoffs and live Workflows before switching. Pause the switch if an
uncertain provider submission or unconfirmed financial outcome cannot be reconciled safely.

Both direct wakes and Workflows use `media-execute-event`. The same database leases and
receipts govern recovery. PENDING work retains its task and next query time. Keep all
review and delivery readers active until accepted work has settled. A rollback requires
the same drain and a coordinated restoration of the previous artifacts. Never delete
pending rows, reset attempts or manufacture a second paid request during cutover.

Sharp and Images encode differently. Retrying an unfinished watermarked output across adapters
can produce a different checksum; existing conditional writes intentionally reject that mismatch.
Do not solve it by overwriting stored assets or switching executors after a timeout. Rollback
follows the same drain procedure. Keep the old Container Worker/classes and deployment versions
until the new path is verified; this change does not delete deployed resources automatically.

Local unit/DB/workerd tests and dry builds are separate from live Cloudflare certification.
Hyperdrive origin TLS/cache configuration, Images entitlement/real transformation, private R2,
provider/payment/mail integration and deployed behavior remain `NOT_COMPLETED` until verified
against an authorized staging/production deployment.

## Local artifact verification

After `pnpm cloudflare:jobs:build`, run
`pnpm --filter @repo/workflows test:artifact:workerd`. This loads the final bundled JavaScript
and WASM in workerd, and checks signed request validation at the actual executor boundary.
Add `--database` with the disposable integration `TEST_DATABASE_URL` on loopback port 55432
to execute a real Prisma query through the local Hyperdrive binding. It polls a random missing
attempt without contacting a provider or changing a generation. CI runs both variants.

For the website, run the following in Linux/WSL after the OpenNext build:

```bash
pnpm cloudflare:web:build
pnpm --filter saas test:artifact:workerd
# With the disposable PostgreSQL database available:
pnpm --filter saas test:artifact:workerd --database
```

The website smoke loads the final JS/WASM and assets, verifies all built editor variants,
privacy bypasses, login, retired routes and response headers. Database mode runs three concurrent
guest capability reads through local Hyperdrive without a `DATABASE_URL` secret. It also checks
the anonymous sign-in boundary and callback handlers.
The hybrid Docker image includes Fontconfig/DejaVu for Sharp SVG text. CI also executes
`apps/jobs-runtime/test-support/image-runtime-smoke.mjs` inside the image without network access
and checks for visible lettering, because a successful image encode can still omit text when
the container has no fonts.

The local browser regression uses real disposable PostgreSQL and MinIO with mock generation
providers. The MinIO CORS origin must exactly match `NEXT_PUBLIC_SAAS_URL`, including its port;
use a separate test MinIO instance when an existing local service permits a different origin.
Do not widen a shared service's configuration merely to run this test.
