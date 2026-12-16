BEGIN;
-- Only the reviewed guest protocol may transfer this upload. Keep the
-- SECURITY INVOKER role grants and take fresh snapshots after lock waits.
CREATE OR REPLACE FUNCTION claim_reviewed_guest_draft_v1(
    claim_hash text, guest_id text, allowed_products jsonb, expected_asset text,
    expected_product text, expected_input jsonb, free_limit bigint,
    auto_delete boolean, temporary_prefix text, test_now timestamptz
) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp SET timezone = 'UTC' AS $$
DECLARE
    b guest_session_bootstrap%ROWTYPE;
    d generation_draft%ROWTYPE;
    a record;
    r storage_usage_reservation%ROWTYPE;
    candidate record;
    owner_key text;
    ordered_owners text[];
    used_bytes numeric;
    at_time timestamptz;
    started timestamptz := clock_timestamp();
    claim_locked timestamptz;
    asset_lock_start timestamptz;
    asset_locked timestamptz;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(claim_hash, 0));
    claim_locked := clock_timestamp();
    at_time := coalesce(test_now, claim_locked);
    SELECT boot AS bootstrap, draft AS draft INTO candidate
      FROM guest_session_bootstrap boot
      JOIN "user" u ON u.id = guest_id AND u."isAnonymous" IS TRUE
      JOIN generation_draft draft ON draft.id = boot."claimedDraftId"
      WHERE boot."claimHash" = claim_hash AND boot."expiresAt" > at_time
        AND ((boot."ownerId" = guest_id AND boot."completedAt" IS NOT NULL) OR
             (boot."ownerId" IS NULL AND boot."completedAt" IS NULL AND boot."principalLeaseToken" IS NULL))
        AND draft."claimTokenHash" = claim_hash AND draft."expiresAt" > at_time
        AND allowed_products ? draft."productKey"
        AND draft."assetId" = boot."sourceAssetId"
        AND NOT EXISTS (SELECT 1 FROM outbox_event
            WHERE "dedupeKey" = 'account-input-copy:v1:' || draft.id
            AND "eventType" = 'ACCOUNT_INPUT_COPY_INTENT')
        AND draft."assetId" = expected_asset AND draft."productKey" = expected_product
        AND draft."inputSnapshot" = expected_input;
    IF NOT FOUND THEN RETURN '{"state":"unavailable"}'; END IF;
    b := candidate.bootstrap;
    d := candidate.draft;
    IF d.status = 'SUBMITTED' THEN
        IF b."completedAt" IS NULL OR d."ownerType" <> 'USER' OR d."ownerId" <> guest_id OR d."submittedByUserId" <> guest_id
        THEN RETURN '{"state":"unavailable"}'; END IF;
        RETURN jsonb_build_object('state','claimed','draftId',d.id,
            'claimLockMs',extract(epoch from claim_locked-started)*1000);
    END IF;
    IF d.status <> 'ACTIVE' THEN RETURN '{"state":"unavailable"}'; END IF;

    WITH bound AS (
        UPDATE guest_session_bootstrap SET "ownerId" = guest_id, "completedAt" = at_time,
            version = version + 1 WHERE id = b.id AND b."completedAt" IS NULL RETURNING id
    )
    UPDATE generation_draft SET "ownerType" = 'USER', "ownerId" = guest_id,
        "submittedByUserId" = guest_id, status = 'SUBMITTED', "updatedAt" = at_time
      WHERE id = d.id AND status = 'ACTIVE' AND "ownerId" = d."ownerId"
        AND "assetId" = d."assetId" AND "productKey" = expected_product
        AND "inputSnapshot" = expected_input AND "expiresAt" > at_time
        AND (b."completedAt" IS NOT NULL OR EXISTS (SELECT 1 FROM bound));
    IF NOT FOUND THEN RAISE SQLSTATE 'ZC001'; END IF;

    -- The existing writer sorts owner IDs in JavaScript before taking advisory
    -- lock + revision fence for each. Both IDs are generated ASCII keys.
    IF octet_length(d."ownerId") <> length(d."ownerId") OR octet_length(guest_id) <> length(guest_id)
    THEN RAISE SQLSTATE 'ZC001'; END IF;
    asset_lock_start := clock_timestamp();
    ordered_owners := CASE
        WHEN d."ownerId" = guest_id THEN ARRAY[guest_id]
        WHEN d."ownerId" COLLATE "C" < guest_id COLLATE "C" THEN ARRAY[d."ownerId", guest_id]
        ELSE ARRAY[guest_id, d."ownerId"] END;
    FOREACH owner_key IN ARRAY ordered_owners LOOP
        INSERT INTO media_owner_storage_fence ("ownerType","ownerId",revision)
          SELECT 'USER',owner_key,1 FROM pg_advisory_xact_lock(
              hashtextextended('media-owner-storage-usage:USER:' || owner_key, 0))
          ON CONFLICT ("ownerType","ownerId") DO UPDATE SET revision = media_owner_storage_fence.revision + 1;
    END LOOP;
    PERFORM pg_advisory_xact_lock(hashtextextended('media-asset-generation-binding:' || d."assetId",0));
    SELECT id, "ownerType", "ownerId", kind, "deletedAt", "byteSize", status, "retentionClass",
        "mimeType", checksum, "deleteAfter", "verificationValidUntil"
      INTO a FROM media_asset WHERE id = d."assetId" FOR UPDATE;
    asset_locked := clock_timestamp();
    IF NOT FOUND OR a."ownerType" <> 'USER' OR a."ownerId" <> d."ownerId" OR a.kind <> 'INPUT'
       OR a."deletedAt" IS NOT NULL OR a."byteSize" <= 0 OR a.status <> 'READY'
       OR a."retentionClass" <> 'GUEST_TRIAL'
    THEN RAISE SQLSTATE 'ZC001'; END IF;
    at_time := coalesce(test_now, asset_locked);
    IF a."deleteAfter" IS NULL OR a."verificationValidUntil" IS NULL
       OR least(b."expiresAt", d."expiresAt", a."deleteAfter", a."verificationValidUntil") <= at_time
    THEN RAISE SQLSTATE 'ZC001'; END IF;

    SELECT reservation AS reservation, (
        SELECT coalesce(sum(bytes),0) FROM storage_usage_reservation
        WHERE "ownerType" = 'USER' AND "ownerId" = guest_id AND status IN ('ACTIVE','COMMITTED')
          AND (NOT auto_delete OR NOT starts_with("referenceKey",temporary_prefix)
               OR "expiresAt" > clock_timestamp())
    ) AS used INTO candidate FROM storage_usage_reservation reservation WHERE "referenceKey" = (
        SELECT 'media-upload:' || id FROM media_upload_session
        WHERE "assetId" = a.id ORDER BY "createdAt" LIMIT 1);
    IF NOT FOUND THEN RAISE SQLSTATE 'ZC001'; END IF;
    r := candidate.reservation;
    used_bytes := candidate.used;
    IF r."ownerType" <> 'USER' OR r."ownerId" <> a."ownerId"
       OR r.status NOT IN ('ACTIVE','COMMITTED') OR r.bytes < a."byteSize"
    THEN RAISE SQLSTATE 'ZC001'; END IF;
    IF used_bytes + (CASE WHEN r."ownerId" = guest_id THEN 0 ELSE r.bytes END) > free_limit
    THEN RAISE SQLSTATE 'ZC002'; END IF;
    -- The existing READY triggers check immutable identity and current moderation
    -- evidence on these two transitions. Both updates roll back on rejection.
    WITH moved AS (
        UPDATE storage_usage_reservation SET "ownerId" = guest_id WHERE id = r.id RETURNING id
    )
    UPDATE media_asset SET status = 'VERIFYING', "updatedAt" = clock_timestamp()
      FROM moved WHERE media_asset.id = a.id;
    UPDATE media_asset SET status = 'READY', "ownerId" = guest_id, "updatedAt" = clock_timestamp() WHERE id = a.id;
    RETURN jsonb_build_object('state','claimed','draftId',d.id,
        'claimLockMs',extract(epoch from claim_locked-started)*1000,
        'assetLocksMs',extract(epoch from asset_locked-asset_lock_start)*1000,
        'assetTransferMs',extract(epoch from clock_timestamp()-asset_locked)*1000);
EXCEPTION
    -- A failed check rolls back binding, ownership and all fence writes.
    WHEN SQLSTATE 'ZC001' THEN RETURN '{"state":"unavailable"}';
    WHEN SQLSTATE 'ZC002' THEN RETURN '{"state":"quota"}';
END;
$$;
COMMIT;
