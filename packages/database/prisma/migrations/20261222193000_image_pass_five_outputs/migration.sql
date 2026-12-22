-- Preserve paid grants, open checkout intents, reservations and historical unit counts.
-- No plan activation or business data updates in this migration.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "payment_checkout_intent" DROP CONSTRAINT "payment_checkout_intent_image_pass_snapshot";
ALTER TABLE "payment_checkout_intent" ADD CONSTRAINT "payment_checkout_intent_image_pass_snapshot" CHECK (COALESCE((
  ("productKind"::text <> 'IMAGE_PASS' AND "imagePassOfferSnapshot" IS NULL)
  OR ("productKind"::text = 'IMAGE_PASS' AND "provider" = 'paypal' AND "ownerType" = 'USER'
      AND "ownerId" = "submittedByUserId" AND "interval" = 'one-time'
      AND jsonb_typeof("imagePassOfferSnapshot") = 'object'
      AND "planKey" = "imagePassOfferSnapshot"->>'offerKey'
      AND ("imagePassOfferSnapshot" @> '{"offerKey":"image-pass-3","units":3}'::jsonb
           OR "imagePassOfferSnapshot" @> '{"offerKey":"image-pass-5","units":5}'::jsonb)
      AND "imagePassOfferSnapshot"->>'provider' = 'paypal'
      AND "imagePassOfferSnapshot"->>'currency' = 'USD'
      AND jsonb_typeof("imagePassOfferSnapshot"->'allowedSkuKeys') = 'array'
      AND (
        ("imagePassOfferSnapshot"->>'offerVersion' IN ('2026-10-19.1', '2026-11-04.1')
          AND "imagePassOfferSnapshot"->>'offerKey' = 'image-pass-3'
          AND "imagePassOfferSnapshot"->>'amount' = '1.00'
          AND NOT ("imagePassOfferSnapshot" ? 'subscriptionPolicy'))
        OR ((("imagePassOfferSnapshot"->>'offerVersion' = '2026-11-04.2' AND "imagePassOfferSnapshot"->>'offerKey' = 'image-pass-3')
          OR ("imagePassOfferSnapshot"->>'offerVersion' = '2026-12-22.1' AND "imagePassOfferSnapshot"->>'offerKey' = 'image-pass-5'))
          AND "imagePassOfferSnapshot"->>'amount' = '2.99'
          AND "imagePassOfferSnapshot"->>'subscriptionPolicy' = 'not-required')
      ))
), FALSE));

ALTER TABLE "image_pass_grant" DROP CONSTRAINT "image_pass_grant_paid_offer_check";
ALTER TABLE "image_pass_grant" ADD CONSTRAINT "image_pass_grant_paid_offer_check" CHECK (COALESCE(
  jsonb_typeof("offerSnapshot") = 'object'
  AND ("offerSnapshot" @> '{"offerKey":"image-pass-3","units":3}'::jsonb
           OR "offerSnapshot" @> '{"offerKey":"image-pass-5","units":5}'::jsonb)
  AND "offerSnapshot"->>'provider' = 'paypal'
  AND "offerSnapshot"->>'currency' = 'USD'
  AND jsonb_typeof("offerSnapshot"->'allowedSkuKeys') = 'array'
  AND (
    ("paidAmountMicros" = 1000000
      AND "offerSnapshot"->>'offerVersion' IN ('2026-10-19.1', '2026-11-04.1')
      AND "offerSnapshot"->>'offerKey' = 'image-pass-3'
      AND "offerSnapshot"->>'amount' = '1.00'
      AND NOT ("offerSnapshot" ? 'subscriptionPolicy'))
    OR ("paidAmountMicros" = 2990000
      AND (("offerSnapshot"->>'offerVersion' = '2026-11-04.2' AND "offerSnapshot"->>'offerKey' = 'image-pass-3')
          OR ("offerSnapshot"->>'offerVersion' = '2026-12-22.1' AND "offerSnapshot"->>'offerKey' = 'image-pass-5'))
      AND "offerSnapshot"->>'amount' = '2.99'
      AND "offerSnapshot"->>'subscriptionPolicy' = 'not-required')
  ), FALSE));

ALTER TABLE "image_pass_unit" DROP CONSTRAINT "image_pass_unit_ordinal_check";
ALTER TABLE "image_pass_unit" ADD CONSTRAINT "image_pass_unit_ordinal_check"
  CHECK ("ordinal" BETWEEN 1 AND 5);

-- Keep the trigger function identity, search path and grants used by the migration verifier.
-- The two existing deferred triggers check the final grant, including late unit insertions.
CREATE OR REPLACE FUNCTION "assert_image_pass_three_units"() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  grant_id TEXT;
  expected INTEGER;
  actual BIGINT;
  last_ordinal INTEGER;
BEGIN
  IF TG_TABLE_NAME = 'image_pass_grant' THEN
    grant_id := NEW."id";
    -- The same USD 2.99 amount can pay for two different quantities.
    IF NOT EXISTS (
      SELECT 1 FROM "payment_checkout_intent" i
      WHERE i."id" = NEW."checkoutIntentId" AND i."ownerId" = NEW."ownerId"
        AND i."imagePassOfferSnapshot" = NEW."offerSnapshot"
    ) THEN
      RAISE EXCEPTION 'IMAGE_PASS_CHECKOUT_OFFER_MISMATCH';
    END IF;
  ELSE grant_id := NEW."grantId"; END IF;
  SELECT ("offerSnapshot"->>'units')::integer INTO STRICT expected
    FROM "image_pass_grant" WHERE "id" = grant_id;
  SELECT count(*), max("ordinal") INTO actual, last_ordinal
    FROM "image_pass_unit" WHERE "grantId" = grant_id;
  IF expected IS NULL OR expected NOT IN (3, 5) OR actual <> expected OR last_ordinal <> expected THEN
    RAISE EXCEPTION 'IMAGE_PASS_UNIT_COUNT_INVALID';
  END IF;
  RETURN NEW;
END; $$;

COMMIT;
