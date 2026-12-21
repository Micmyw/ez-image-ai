# Confirmed Kie image failures and policy rejections

This recovery applies only to legacy image jobs. It never changes price, audience, provider
credentials, input moderation, admission capacity limits or the separate video engine.

Provider consumption and customer billing are separate facts. New ordinary CREDITS quotes freeze
`kiePolicyRejectionBillingPolicy=charge-quoted-credits-v1`. A supported proven sensitive rejection
under that policy charges the full original quote once, including the first rejection, and ends
`FAILED / PROVIDER_POLICY_REJECTED_CHARGED`; it never consumes the output-review waiver.
The provider cost remains zero in the attempt evidence. Historical unmarked quotes retain their
zero-charge/release contract. Already-settled jobs are never reopened or backcharged. Image passes
and sponsored anonymous trials keep their independent funding contracts.

## Automatic closure

As of December 21, 2026, a verified failure without output ends the customer hold even
when earlier polls showed a positive supplier cost. Bind the authenticated record to
the attempt, task, model when present, and observation time. Require a single legacy
image attempt, an active matching reservation and no evidence of delivery. A prior
charge requires an exact model match. Preserve the earlier cost and charge observation.
Log the previous and terminal amounts under `MEDIA_KIE_SUPPLIER_COST_REVIEW` when they
conflict. A zero on the final task record alone does not establish a billing reversal.

Technical failures retain their existing codes. Other confirmed failures without a
proven billable rejection end as `KIE_IMAGE_FAILED_NO_OUTPUT` and release the reservation
under the original expiry, debt and revocation rules. Google's generic request to adjust
the prompt does not establish a policy violation. Sponsored trials release the sponsor
reservation without restoring a consumed trial. Image Pass still requires usable delivery.

Only authenticated retrieval can produce the automatic failure receipt. A transport error,
an unsuccessful lookup, an unconfirmed submission, a mismatched task or conflicting
output evidence cannot trigger this path. The attempt lock fences signed success notices.
The settlement transaction rechecks the original rejection against the stored failure
and terminal receipts before charging. Never issue a replacement grant or submit a
replacement generation to close a failed task.

### Charging a policy rejection

The authenticated Kie `jobs/recordInfo` response must identify the same task, report
`state=fail`, explicit `creditsConsumed=0`, no output and a supported code/message pair.

| Code | Exact provider message                                                                                                       | Model scope                        |
| ---- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| 400  | The input or output was flagged as sensitive. Please try again with different inputs.                                        | Existing supported Kie image tasks |
| 422  | The input or output was flagged as sensitive. Please try again with different inputs.                                        | `gpt-image-2-image-to-image`       |
| 400  | Sorry, but the image we created may violate OpenAI's content policies.                                                       | `gpt-image-2-image-to-image`       |
| 400  | No images found in AI response. The image was filtered out because it violated Google's Generative AI Prohibited Use policy. | `nano-banana-2-lite`               |

The GPT Image 2 edit and Google variants require authenticated API retrieval. The separate
administrator dashboard procedure still requires the first pair and `consumeCredits=0`.
Unrecognized fields on a failed API record, unexpected result shapes, conflicting aliases,
or callback-only observations cannot authorize settlement. Missing consumption cannot
authorize a policy charge.
The evidence retains its source and UTC observation time.

Any conflicting prior success, output URL, transfer envelope, output asset or additional
attempt retains the reservation for manual reconciliation. A recognized rejection uses the
existing `GENERATION_SETTLE` Outbox and stable `settle:<job>` / `settle:<job>:release` ledger
references. The locked settlement reloads the same attempt evidence before a new-policy charge.
An unmarked historical job ends `FAILED` with `PROVIDER_POLICY_REJECTED_NO_CHARGE`; its owner
receives only the amount restorable under the existing lot expiry/refund/debt rules. An unknown
policy version or conflicting evidence stays held without charging or releasing the reservation.

## Displaying the outcome while billing is open

Guests within their result window see the provider rejection, the absence of an image and
their actual trial status. The signed-in editor, detail and history views show the failed edit.
The detail response uses `PROVIDER_POLICY_REJECTED_BILLING_PENDING` while accounting is open.
The underlying job remains in reconciliation or finalization until its funding contract settles.
An expired guest link keeps its existing expiry.

For a historical reconciliation hold, the status reader checks the owner, single Kie attempt,
absence of output, and matching authenticated terminal and diagnostic receipts from the same
task and observation. The public response describes a provider policy refusal. The specific
trigger can be unknown. The display check has no authority to settle, reopen a trial or retry
the task. New conflict audits capture both the authenticated zero and the previously recorded
provider cost.

### 2026-12-12 incident (historical)

Production database reads and authenticated lookups of all four original Kie tasks confirmed
their failure. All four used GPT Image 2 image editing and had a single attempt.
Times below are job creation times in Asia/Shanghai.

| Local time      | Funding         | Job ID suffix | Provider response            |
| --------------- | --------------- | ------------- | ---------------------------- |
| Dec 12 04:45:01 | Guest trial     | `tp8uil2q`    | 400, flagged as sensitive    |
| Dec 11 04:09:58 | Guest trial     | `vq366sld`    | 422, flagged as sensitive    |
| Dec 11 03:58:46 | Account credits | `y0chevgd`    | 400, OpenAI content policies |
| Dec 10 22:19:54 | Guest trial     | `7eo4t4db`    | 400, OpenAI content policies |

Each final task record reported zero provider credits consumed. EzPic had already retained
`providerCharged=true` and a provider cost of 15,000 USD micros per attempt. None had a result
URL, transfer envelope, or output asset. Each reservation still held five EzPic credits with
no settlement or release entry. The three guest reservations were sponsor-funded, and their
one-time trials were consumed when Kie accepted the tasks.

The production records establish the generation outcome. Reconciling the conflicting costs
requires the Kie debit and any reversal for each exact task. An account-wide balance or a
repeat of the final task status cannot establish those amounts. At the time the reservations
remained open. The existing administrator zero-cost repair below rejects a
conflicting stored charge. In a read-only replay against the four original records, the local
code recognized all four refusals and the automatic settlement check returned false for each.
It showed the Dec 12 guest rejection and preserved both expired guest result windows.
The available browser session opened the Kie logs sign-in screen. No authenticated
per-task debit or reversal was available in that session. Verification and code changes for
this incident were local. Production records were read only.

## Held historical tasks

For the authorized December 21 batch, use a fresh authenticated lookup for each original
task. Only the 15 reviewed job and attempt pairs are in scope. Recheck the quote, reservation,
original failed observation, active work, outputs and ledger under locks before calling
`stageRetrievedKieFailure` with `held-recheck`. Keep automatic polling and ordinary callbacks
out of this repair. Verify the original settlement event, ledger, balance, sponsor expiry
and consumed-trial state after processing. The following dashboard procedure is a separate,
stricter option for historical tasks with no conflicting cost.

1. Re-read the exact job, attempt, task identity, original reservation and ledger. Confirm the
   task is still `NEEDS_RECONCILIATION` with `RECONCILIATION_TERMINAL_UNVERIFIED`, the reservation
   is active/unsettled and no output or conflicting billing evidence exists.
2. In the authenticated Kie dashboard, filter by that exact task and a date window covering
   its creation. Record a fresh successful dashboard response, explicit `consumeCredits=0`,
   terminal rejection and absence of result URLs. Exclude the provider `param` object,
   prompts, private media URLs, callback tokens and credentials from exported evidence.
3. In **Admin → Media operations → Confirmed Kie rejection recovery**, enter the attempt ID,
   an evidence reference, reason and sanitized JSON below. This is an administrator attestation
   to externally reviewed dashboard evidence, not a server claim that it queried the dashboard.
   Observation must be within 15 minutes, not future-dated. No credit amount can be supplied.
4. Submit once. An identical retry reuses the same command key and audited result. The action
   locks the original attempt/job, clears reconciliation leases, saves before/after evidence
   and commits one settlement intent. A later success already recorded before recovery blocks
   the action; late callbacks/polls cannot revive a completed attempt.
5. Wait for the existing worker to consume the settlement intent. Confirm one SETTLE under the
   original frozen quote: zero plus RELEASE for historical unmarked credit jobs, or the full quote
   and no RELEASE for the new charged policy. Confirm reservation finalized, job/attempt terminal,
   the correct owner's balance and released capacity. A queued response alone does not prove
   financial settlement. Expired or
   revoked credits must not become spendable again. Do not issue a replacement GRANT.

```json
{
	"version": 1,
	"provider": "kie",
	"source": "dashboard-log",
	"taskId": "EXACT_PROVIDER_TASK_ID",
	"model": "nano-banana-2-lite",
	"state": "fail",
	"failCode": "400",
	"failMsg": "The input or output was flagged as sensitive. Please try again with different inputs.",
	"consumptionField": "consumeCredits",
	"consumedCredits": 0,
	"outputCount": 0,
	"observedAt": "REPLACE_WITH_ACTUAL_UTC_OBSERVATION"
}
```

## Rollout and validation

Publish compatible Jobs settlement receivers before the website begins producing charged-policy
quotes, then verify each exact
commit/version. No database migration or new runtime setting is required. Keep the compatible
receiver until any committed settlements drain. Public checks and administrator recovery do not
authorize a real paid generation or resubmission of rejected content.

Regression coverage includes provider evidence provenance and absence, unknown outputs, duplicate
repairs/settlements, stale leases/callbacks, a success before recovery, conflicting charges,
expired lots, separate owners, shared capacity and video engine isolation. Local test databases
and mocked provider responses do not establish real provider generation success.
