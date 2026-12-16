-- Check for an exact subscription reference to a non-live billing plan. Build outside a transaction.
CREATE INDEX CONCURRENTLY "subscription_planId_idx" ON "subscription"("planId");
