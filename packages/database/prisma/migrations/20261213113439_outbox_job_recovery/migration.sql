-- Retain the initial settlement and latest archive checkpoints after ACK.
-- Each lookup is scoped to a single job or original. Build outside a transaction.
CREATE INDEX CONCURRENTLY "outbox_job_recovery_idx" ON "outbox_event" ("aggregateId")
  WHERE ("aggregateType" = 'GENERATION_JOB' AND (
    "eventType" = 'GENERATION_SETTLE'
    OR ("eventType" IN ('GENERATION_FINALIZE', 'GENERATION_FINALIZE_RETRY') AND "status" IN ('PENDING', 'LEASED'))
  )) OR ("aggregateType" = 'MEDIA_ASSET' AND "eventType" = 'MEDIA_OUTPUT_ARCHIVE');
