BEGIN;
-- One autocommit statement for a completed, reviewed upload. VOLATILE lets each
-- internal statement see commits made by the previous lock holder at READ COMMITTED.
CREATE FUNCTION claim_reviewed_guest_draft_v1(
    claim_hash text, guest_id text, allowed_products jsonb, expected_asset text,
    expected_product text, expected_input jsonb, free_limit bigint,
    auto_delete boolean, temporary_prefix text, test_now timestamptz
) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp SET timezone = 'UTC' AS $$
DECLARE
    b guest_session_bootstrap%ROWTYPE;
    d generation_draft%ROWTYPE;
    a media_asset%ROWTYPE;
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
    projection jsonb;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(claim_hash, 0));
    claim_locked := clock_timestamp();
    at_time := coalesce(test_now, claim_locked);
    SELECT boot AS bootstrap, draft AS draft, EXISTS (
        SELECT 1 FROM outbox_event WHERE "dedupeKey" = 'account-input-copy:v1:' || draft.id
        AND "eventType" = 'ACCOUNT_INPUT_COPY_INTENT') AS has_copy INTO candidate
      FROM guest_session_bootstrap boot
      JOIN "user" u ON u.id = guest_id AND u."isAnonymous" IS TRUE
      JOIN generation_draft draft ON draft.id = boot."claimedDraftId"
      WHERE boot."claimHash" = claim_hash AND boot."expiresAt" > at_time
        AND ((boot."ownerId" = guest_id AND boot."completedAt" IS NOT NULL) OR
             (boot."ownerId" IS NULL AND boot."completedAt" IS NULL AND boot."principalLeaseToken" IS NULL))
        AND draft."claimTokenHash" = claim_hash AND draft."expiresAt" > at_time
        AND allowed_products ? draft."productKey"
        AND (expected_asset IS NULL OR draft."assetId" = expected_asset);
    IF NOT FOUND THEN RETURN '{"state":"unavailable"}'; END IF;
    b := candidate.bootstrap;
    d := candidate.draft;
    projection := jsonb_build_object('id', d.id, 'productKey', d."productKey",
      'assetId', d."assetId", 'inputSnapshot', d."inputSnapshot");
    IF candidate.has_copy
    THEN RETURN '{"state":"legacy"}'; END IF;
    IF d.status = 'SUBMITTED' THEN
        IF d."ownerType" <> 'USER' OR d."ownerId" <> guest_id OR d."submittedByUserId" <> guest_id
        THEN RETURN '{"state":"unavailable"}'; END IF;
        IF b."completedAt" IS NULL THEN RETURN '{"state":"legacy"}'; END IF;
        RETURN jsonb_build_object('state','claimed','draft',projection,
            'claimLockMs',extract(epoch from claim_locked-started)*1000);
    END IF;
    IF d.status <> 'ACTIVE' THEN RETURN '{"state":"unavailable"}'; END IF;
    IF d."assetId" IS NULL OR b."sourceAssetId" IS DISTINCT FROM d."assetId"
    THEN RETURN '{"state":"legacy"}'; END IF;
    -- Only transfer the exact snapshot normalized by the server-side model contract.
    IF expected_product IS DISTINCT FROM d."productKey" OR expected_input IS DISTINCT FROM d."inputSnapshot"
    THEN RETURN jsonb_build_object('state','inspect','draft',projection); END IF;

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
    -- lock + revision fence for each. Keep its ordering for non-ASCII identities.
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
    SELECT * INTO a FROM media_asset WHERE id = d."assetId" FOR UPDATE;
    asset_locked := clock_timestamp();
    IF NOT FOUND OR a."ownerType" <> 'USER' OR a."ownerId" <> d."ownerId" OR a.kind <> 'INPUT'
       OR a."deletedAt" IS NOT NULL OR a."byteSize" <= 0 OR a.status <> 'READY'
       OR a."retentionClass" <> 'GUEST_TRIAL'
    THEN RAISE SQLSTATE 'ZC001'; END IF;
    at_time := coalesce(test_now, asset_locked);
    IF least(b."expiresAt", d."expiresAt") <= at_time
    THEN RAISE SQLSTATE 'ZC002'; END IF;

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
    THEN RAISE SQLSTATE 'ZC001'; END IF;
    -- The existing READY triggers check immutable identity and current moderation
    -- evidence on these two transitions. Both updates roll back on rejection.
    WITH moved AS (
        UPDATE storage_usage_reservation SET "ownerId" = guest_id WHERE id = r.id RETURNING id
    )
    UPDATE media_asset SET status = 'VERIFYING', "updatedAt" = clock_timestamp()
      FROM moved WHERE media_asset.id = a.id;
    UPDATE media_asset SET status = 'READY', "ownerId" = guest_id, "updatedAt" = clock_timestamp() WHERE id = a.id;
    RETURN jsonb_build_object('state','claimed','draft',projection,
        'source', jsonb_build_object('bootstrapId',b.id,'promotionPeriod',b."promotionPeriod",
            'draftId',d.id,'assetId',a.id,'ownerId',guest_id,'mimeType',a."mimeType",
            'byteSize',a."byteSize"::text,'checksum',a.checksum,'deleteAfter',a."deleteAfter"::timestamptz,
            'claimExpiresAt',least(b."expiresAt",d."expiresAt")::timestamptz,
            'verificationValidUntil',a."verificationValidUntil"::timestamptz),
        'claimLockMs',extract(epoch from claim_locked-started)*1000,
        'assetLocksMs',extract(epoch from asset_locked-asset_lock_start)*1000,
        'assetTransferMs',extract(epoch from clock_timestamp()-asset_locked)*1000);
EXCEPTION WHEN SQLSTATE 'ZC001' THEN
    -- Undo *all* writes and fence revisions before asking the existing protocol
    -- to handle legacy assets, account copies, or paid overflow entitlements.
    RETURN '{"state":"legacy"}';
WHEN SQLSTATE 'ZC002' THEN
    RETURN '{"state":"unavailable"}';
END;
$$;

REVOKE ALL ON FUNCTION claim_reviewed_guest_draft_v1 FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON FUNCTION claim_reviewed_guest_draft_v1 FROM anon;
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON FUNCTION claim_reviewed_guest_draft_v1 FROM authenticated;
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN
        REVOKE ALL ON FUNCTION claim_reviewed_guest_draft_v1 FROM service_role;
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'ezpic_app') THEN
        GRANT EXECUTE ON FUNCTION claim_reviewed_guest_draft_v1 TO ezpic_app;
    END IF;
END;
$$;
COMMIT;
