-- Keep writes online. PostgreSQL requires a standalone statement here.
CREATE INDEX CONCURRENTLY "outbox_copy_pending_idx"
  ON "outbox_event" ("availableAt", "createdAt", "id")
  WHERE ("eventType" = 'ACCOUNT_INPUT_COPY_INTENT' AND (
    "payload"->>'phase' NOT IN ('READY','CLEANED')
    OR ("payload"->>'phase'='READY' AND "payload"->>'uncertainWriter'='true')
  ));
