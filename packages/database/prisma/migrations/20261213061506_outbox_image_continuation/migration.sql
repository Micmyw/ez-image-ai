-- Exclude unrelated cleanup timers from the index used by image continuations.
-- PostgreSQL requires this concurrent build to be a standalone statement.
CREATE INDEX CONCURRENTLY "outbox_image_continuation_idx" ON "outbox_event" ("aggregateId")
  WHERE "status" IN ('PENDING', 'LEASED')
    AND "eventType" IN ('GENERATION_DISPATCH', 'MEDIA_ASSET_VERIFY');
