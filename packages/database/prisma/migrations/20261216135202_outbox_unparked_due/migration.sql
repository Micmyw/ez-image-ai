-- Match cleanupRetention(false). Keep the full pending index for an authorized resumption.
CREATE INDEX CONCURRENTLY "outbox_unparked_due_idx"
  ON "outbox_event"("availableAt", "createdAt", "id")
  WHERE ("status" IN ('PENDING','LEASED')
    AND NOT ("aggregateType" = 'MEDIA_ASSET'
      AND "eventType" IN ('MEDIA_OBJECT_DELETE', 'MEDIA_UPLOAD_CLEANUP', 'MEDIA_MULTIPART_ABORT')
      AND "lastError" IS NOT DISTINCT FROM 'MEDIA_IMAGE_AUTOMATIC_DELETION_PAUSED'));
