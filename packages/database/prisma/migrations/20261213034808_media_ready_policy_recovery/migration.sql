-- Keep writes online. PostgreSQL requires a standalone statement here.
CREATE INDEX CONCURRENTLY "media_asset_ready_policy_idx"
  ON "media_asset" ("verificationProvider", "verificationRuleVersion", "verificationPolicyVersion", "verificationValidUntil")
  WHERE ("verificationEngine" = 'legacy' AND "deletedAt" IS NULL
    AND ("verificationProvider" IS NULL OR "verificationProvider" NOT LIKE '%sightengine%')
    AND NOT ("kind" = 'OUTPUT'
      AND ("outputTransferToken" IS NOT NULL OR "finalizedAt" IS NULL OR "checksum" IS NULL
        OR "byteSize" <= 0))
    AND "status" = 'READY');
