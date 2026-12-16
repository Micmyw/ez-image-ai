-- Check for an exact checkout reference to a non-live billing plan. Build outside a transaction.
CREATE INDEX CONCURRENTLY "payment_checkout_intent_billingPlanId_idx" ON "payment_checkout_intent"("billingPlanId");
