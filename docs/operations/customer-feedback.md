# Customer feedback

## Handling incoming feedback

1. Check `/admin/support` with platform ticket permissions. The generator, error report and footer open the same dialog. **Send feedback** saves a ticket and first message together. Successful submissions show a receipt number. A registered account can follow the receipt to `/settings/support`. The inbox selects the matching personal ticket on the first page and scrolls to its messages.
2. Guest submissions are visible only within platform support. Guests receive a reference number and have no thread access. The optional email on the detail screen is unverified. Verify ownership before discussing an account or awarding credits. Guests cannot receive an in-app reply. Close the ticket after review.
3. Check the separate mailbox at `support@ezimageai.com`, including spam. **Open email draft** prepares a message in the customer's email app. The customer sends it there and can attach a redacted screenshot. Email does not create a ticket. No address is guessed if `NEXT_PUBLIC_SUPPORT_EMAIL` is missing.

The dialog keeps unsent fields in memory when closed and reopened from the same entry. Nothing adds prompts, images, payment information or error metadata. A lost acknowledgement leaves the original request available for explicit retry. A different owner or changed content cannot replay the same receipt. No contact or feedback text is sent to analytics. Consented observations count opens, email clicks and acknowledgements separately. The server records `feedback_received` after the first direct write when analytics are permitted. Count tickets and incoming email independently for actual receipt.

## Rollout and verification

Apply `20261222230000_direct_feedback` before rolling out the updated readers and the writer. The nullable owner applies only to a personal feedback receipt without an organization. Keep compatible readers after any guest submission. Do not restore a required owner or attach guest messages to user accounts. The form checks the configured site origin, resolves ownership on the server and limits new guest submissions to three per ten-minute window per trusted client address (IPv6 /64). Unknown addresses share a fallback bucket. Verify the trusted proxy setting and the site origin in the intended environment. The existing personal ticket limit still applies.

The earlier mobile layout placed both delivery options below the initial viewport. The direct form uses a visible send action, optional contact and a confirmation, following the optional email pattern in Sentry's feedback widget and Chrome's in-product reporting flow. On an isolated database, verify the small viewport, rejection of blank messages, close and reopen, retries after a lost response, platform access to guests and personal access to registered tickets. The browser cases live in `apps/saas/tests/feedback.public-routes.spec.ts`.

The gift uses CSS/SVG only. Its reserved 24-pixel icon sits in a 44-pixel touch target in normal document flow. A single short burst precedes opening; a cancellable 400 ms timer handles missing animation events and is cleared on completion/unmount. Reduced-motion users and the plain error-report entry open immediately. There are no continuous particles or added dependencies.

## Manual reward review

Accepted suggestions or bug reports may receive 100–1,000 credits, with the amount decided by operations. Opening the dialog, sending an email or reporting a duplicate does not automatically create an entitlement. The account email must be verified before any award.

Feedback creates no automatic grant or new administrator permission. Authorized grant tooling must reuse `createCreditGrant` in `packages/database/prisma/queries/media/credits.ts`, the immutable GRANT ledger and a stable per-award `referenceKey`. Record the reviewed submission, recipient, operator and agreed amount. Retries must reuse the same reference and payload. Never update balances directly or award twice for the same feedback across channels.
