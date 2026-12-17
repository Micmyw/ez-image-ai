-- The full retention index remains available when ordinary image cleanup resumes.
CREATE INDEX CONCURRENTLY "media_asset_guest_cleanup_idx"
  ON "media_asset" ("deleteAfter", "createdAt", "id")
  WHERE "retentionClass" = 'GUEST_TRIAL'
    AND ("verificationEngine" <> 'legacy' OR "mimeType" NOT LIKE 'image/%')
    AND ("status" <> 'DELETED' OR "deletedAt" IS NULL);
