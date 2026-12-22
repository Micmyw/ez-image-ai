# Starter monthly subscription

## Scope

The live Starter catalog charges USD 9.90 per paid month for 250 credits.
The original request used “9.9 元”. The current USD mapping does not establish approval for a currency change.
PayPal and Waffo use separate monthly subscriptions with the same terms.
There is no annual Starter price, trial, setup fee or automatic change to an existing plan.
Monthly and yearly Pro, Ultimate and Max prices and existing purchases keep their terms.

## Why the homepage shows an edit count

Krea and Photoroom explain credits using examples tied to a model or action. The earlier
Media.io review in the homepage showcase research informed the single dismissible preview.
These examples do not establish conversion lift. The goal here is to let a light user judge
the cost of one paid month before opening checkout.

The preview uses the public price and the configured GPT Image 2 1K credit cost. At 5 credits
per edit, 250 credits cover 50 such edits. Other models and settings can cost more. Starter
costs less up front than Pro monthly but costs about 46% more per credit. Do not call it a
discount or apply the annual savings badge.

The existing homepage preview controls when the offer appears. Keep draft recovery, early
editing, deep links, keyboard dismissal and privacy controls intact. Suppress the recommendation
for blocking subscriptions and unfinished checkouts. Clicking opens a focused monthly review.
Only a subsequent checkout action can create a payment intent. When a user switches to
yearly while Starter is selected, require a new choice.

## Choosing in the editor

Keep people in the editor while they compare a monthly allowance with a one-time pack.
Offer Starter for a confirmed credit shortfall or when a user explicitly explores a paid
setting. Use the cost of that exact selection in both the offer and the review. At 11 credits
per edit, 250 credits cover 22 full edits. Suppress the shortcut when one edit costs more
than the monthly allowance, a usable pass already covers it, or the balance is uncertain.
Keep full plan comparison available without asking people to choose a payment method first.

Closing a review leaves the live draft in place and drops only that review's temporary copy.
Returning from checkout restores a matching account's draft. The guest text sign-in handoff
is separate. An unfinished checkout takes precedence over a newly selected Starter plan.

## Measuring the change

Prioritize the path from an actual offer view to a deliberate click on the same entry.
Compare the same period, device type and eligibility conditions. Record sign-in requests,
checkout requests, navigation attempts and errors separately. Check settled first payments
and credit grants in the billing records. Retain completed edits as a guardrail against
interrupting creation. See [Starter measurement](../operations/website-analytics.md).
Do not infer drop-off from independent counts across login or from old clicks without views.

## Billing and release

1. Verify a regular, active monthly product with each selected merchant. Check currency,
   amount, one-month interval, no setup fee or trial, unlimited renewals and live webhook scope.
2. Store the matching server-side monthly IDs. The Cloudflare build secret
   `STARTER_PLAN_BINDINGS` accepts a JSON object with `PAYPAL_PLAN_ID_STARTER_MONTHLY`,
   `WAFFO_PRODUCT_ID_STARTER_MONTHLY`, or both. Keep the existing environment and other
   mappings unchanged in both website and jobs builds.
3. Inspect the billing preflight manifest. Add only new provider-specific PLAN snapshots,
   version 1, starter, month, 250 credits, USD 9,900,000 micros.
   Match the current subscription pricing cohort and the live or prod provider environment.
   Never edit a prior snapshot. No schema migration is needed.
4. Confirm compatible consumers and both runtime mappings, then check provider availability
   and pricing. Each confirmed payment grants a single monthly credit lot. Credits expire at
   that period's end. Existing conditional first-subscription compensation is independent.
   Keep payment identity, refund and cancellation checks in place. Real settlement and
   renewal require separate evidence from the merchant and ledger.
5. To pause sales, remove only the Starter mappings from new checkout configuration.
   Preserve historical snapshots, existing renewals, webhooks, management and refunds.
   A code rollback must retain support for already accepted Starter purchases.
