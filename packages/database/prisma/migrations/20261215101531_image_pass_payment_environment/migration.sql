-- Keep the public Image Pass and checkout checks off the live payment history. Build outside a transaction.
CREATE INDEX CONCURRENTLY "payment_event_non_live_idx" ON "payment_event"("provider")
  WHERE ("provider" = 'paypal' AND "providerEnvironment" IS DISTINCT FROM 'live')
     OR ("provider" = 'waffo' AND "providerEnvironment" IS DISTINCT FROM 'prod');
