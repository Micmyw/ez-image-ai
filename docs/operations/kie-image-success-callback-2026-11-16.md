# Kie image success callbacks

Owner decision, 2026-11-16: use complete successful image callback URLs without a
second Kie result confirmation. Verify Kie's official task/time HMAC locally, and
retain the existing attempt-bound URL token. This change does not turn a provider
success into a SeeAPI content approval.

## Source evidence

The following official `onImageGenerated` success examples contain
`data.resultJson`, a JSON string with a `resultUrls` array:

| Model                   | Official reference                                       |
| ----------------------- | -------------------------------------------------------- |
| MiniMax H3 image edit   | <https://docs.kie.ai/market/minimax-h3/image-edit>       |
| Nano Banana 2 Lite      | <https://docs.kie.ai/market/google/nano-banana-2-lite>   |
| Seedream 5.5 image edit | <https://docs.kie.ai/market/seedream/5-5-image-to-image> |

These are provider documentation examples checked on 2026-11-16, not captured
production callback payloads. Historical image notices stored task identity only,
so their discarded body URLs cannot be reconstructed. GPT Image 2.6 Flare's page
recommends callbacks but did not expose a callback result example in the fetched
page; it is not counted as an independently verified success example here.

The [official signature contract](https://docs.kie.ai/common-api/webhook-verification)
is Base64 HMAC-SHA256 of `taskId.timestampSeconds`. It does not sign the result
body. Trusting the successful image body is the explicit owner decision, not a
stronger guarantee supplied by HMAC. Video and failed-image billing verification
keep their existing authenticated retrieval policy.

## Implemented receiver behavior

- Reuse `KIE_WEBHOOK_SECRET`, already used by video. The production website's
  secret metadata confirmed this binding exists; this does not prove its value or
  a real image callback signature. No credentials were changed or displayed.
- Validate the local attempt token, bounded body and consistent task IDs, then
  the official timestamp and signature. Configured receivers reject missing or
  invalid HMAC headers before database access. Timestamp tolerance remains the
  existing video policy: at most 300 seconds old or 30 seconds ahead.
- With both checks passed, accept `code=200`, `state=success` and exactly one
  HTTPS output on the configured provider host allowlist. Require the callback
  model to match the stored image attempt. Failures, missing or ambiguous results
  retain query recovery. A receiver without the official key remains query-only.
- Store only the successful output URL, model/task identity, receipt time,
  callback provenance and valid optional `creditsConsumed`. Reported provider cost
  uses the same conversion as the Kie query adapter and cannot reduce a previously
  recorded cost. Missing/invalid costs remain unknown, not zero. Do not retain the
  echoed prompt or input URLs, or use callback amounts to change frozen customer billing.
- Background callback persistence uses one transaction with **two business SQL statements**: lock/read
  the attempt and job together; then combine inbox persistence, due-time update
  and phase-owner projection. BEGIN/isolation/COMMIT are additional transaction
  protocol operations, not included in that count.
- A complete result may upgrade a previous incomplete notice once. Duplicate
  complete callbacks cannot replace its URL, reset a consumed notice or steal an
  active processing lease. The immediate due marker is epoch, avoiding extra
  delay when application and database clocks differ.
- The existing claim statement joins the private callback result in the same
  read. Normal successful execution skips both `Kie.retrieve` and normalization
  of a second response. Recovery after a claimed worker dies reuses the same
  stored result. Early callbacks do not establish provider acceptance; they wait
  for the actual submission to bind the matching task. Manual recovery stays held.

## Actual display chain

```mermaid
flowchart LR
    A[模型生成完成] --> B[成功回调携带图片链接]
    B --> C[SeeAPI 审核]
    C -->|通过| D[客户展示]
```

New submissions sign a V2 callback context containing the existing job, owner,
attempt, model, selected format and expiry. It is authenticated locally alongside
the official Kie signature; it needs no database lookup to submit review. Normal
PNG/JPEG URLs go straight to SeeAPI. No source GET/HEAD, thumbnail, full-file digest,
output registration, Kie GET or R2 write precedes that POST. GIF/SVG/WebP use the
existing thumbnail converter, including the bounded nine-frame GIF contact sheet.
A terminal authenticated `MEDIA_INVALID` for a direct URL can use the same converter;
unknown submission, content rejection and unrelated technical failures cannot.

SeeAPI's deterministic idempotency key handles callback replay without a pre-POST
database fence. An accepted task is saved in the private per-job delivery hub.
The request queries it after the first two-second minimum and then at least every
one second, respecting longer Retry-After within a bounded short-poll window. Ordinary completion does not wait for
the slower SeeAPI webhook. The original image Workflow is the durable query-only
recovery path after the short request lifetime ends.

An authenticated complete ALLOW publishes a private short-lived review receipt
and a URL-free notification. Result readers can return a private signed original
before its MediaAsset/READY transaction completes. They still check the current
accepted job, owner or exact guest grant, task, deletion, re-review and expiry.
The receipt freezes both review rule and policy version. The original URL is deliberately trusted to remain stable, as authorized by the
owner; this is not a claim of cryptographic byte equality. No URL hash is stored
as an image checksum.

`/api/media/original` handles GET and HEAD in the canonical website Worker. Both
require a valid signature, current review policy and a fresh authorization read.
For a short-lived review receipt, HEAD checks the permitted source authority locally
and returns metadata without fetching bytes, watermarking or guessing the length.
An imported asset with a recorded size and checksum can provide its length and ETag.

For receipt GET, authorization runs after source headers are ready or after guest
watermarking. Revocation during setup denies delivery. The first inline account
preview can stream before background hashing and archival. Its one-use hint is
held in hub memory only. Downloads, repeat visits and reads without that hint
check access before opening the source as well. Reuse an archived copy only for
the same approved binding, source, size and checksum. Guests may share a pending
watermarked render, never a clean original. Edit actions can materialize an
approved input on demand without waiting for archive or settlement.

## Background storage and accounting

```mermaid
flowchart TD
    A[SeeAPI 已受理] --> B[后台保存回调与任务关联，唤醒已有工作流]
    C[审核通过并已开放展示] --> D[后台读取原图，计算真实摘要与大小]
    D --> E[合并资产、审核证据、绑定与归档意图写入]
    E --> F[提交 READY 状态]
    F --> G[R2 独立归档与失败重试]
    F --> H[已有任务完成和幂等结算]
    B --> G
```

None of these background operations is awaited by the approval publication.
The importer combines metadata/evidence/binding/archive intent in one write
statement and then performs the final READY update in the same transaction. The
existing database READY trigger requires that final statement to observe the
already-written approval; changing it would not improve customer visibility.
The importer does not mutate the ledger, release reservations, or grant access to
other owners. Existing first-generation pending review can adopt the exact same
authenticated SeeAPI task; deletion, re-review and conflicting history deny it.

Source byte hashes are computed after approval and retained for archive integrity
and existing input/accounting readers. Audit provenance identifies URL review and
subsequent byte inspection separately. Archive leases, quota, retention and
financial idempotency keep their existing owners. Old and incomplete callbacks
retain query recovery. Accepted direct reviews retain their request marker so a
recovering worker adopts the same task/key instead of issuing a random-key review.
An authenticated invalid-media conversion retains its original failed task and
machine-code evidence alongside the converted review. Persisted image approval
keeps the existing no-calendar-expiry policy; only transport receipts and signed
URLs have the new short lifetime, while guest retention remains unchanged.

## Rollout and verification boundary

The callback feature uses the existing provider-original delivery setting and
Kie/SeeAPI keys. With direct review enabled and the webhook secret configured,
eligible image requests carry signed V2 context and a persisted `directOutputReview`
marker. When direct delivery is disabled, the current submitter signs only the
attempt identity. A callback without valid review context cannot issue a preview
receipt. Accepted direct reviews must still recover their recorded task.

The current image protocol requires a coordinated release. Follow the migration,
drain and rollback steps in the [image generation record](evidence/image-generation-worker-cpu-2026-12-12.md).
Keep callback, review, delivery and settlement available to accepted jobs during the
drain. Do not mix website and jobs builds from different protocols.

Focused local checks include direct-URL operation order, special-format conversion,
deterministic replay, approval while database work is blocked, immediate streamed
access, deletion denial, real PostgreSQL import/idempotency, and real workerd
delivery persistence/eviction/expiry. Existing callback, archive and settlement
checks are retained. Local checks do not certify deployment or production latency.
The measured 1.38 seconds was model completion to callback ingress, not a prediction
for the complete review/display chain. Do not promise 11.3 seconds becomes 1.38.

Final local verification on 2026-11-16: 315 focused checks passed across jobs/API,
editor/guest hooks, real PostgreSQL import/recovery/settlement/edit admission, and
the real workerd delivery hub. The Chromium comparison-stability run passed all
24 assertions and closed its browser/server. Changed-file lint/format/diff checks and
config/database/jobs/API/workflows/SaaS type checks passed. This does not include a
new production build, Git publication, deployment, or paid live generation.
