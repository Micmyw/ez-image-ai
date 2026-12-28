-- Narrow the existing MiniMax allowance only for the dedicated single-reference preset.
-- No historical quotes, receipts or financial records are rewritten.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE "generation_quote" ADD CONSTRAINT "generation_quote_hungry_cat_reference_check"
CHECK (
 CASE WHEN "catalogVersion" = 'hungry-cat-pov-2026-12-29.1'
  OR "inputSnapshot" ? 'hungryCat'
  OR "inputSnapshot"->>'modelContractVersion' = 'hungry-cat-pov-2026-12-29.1'
 THEN COALESCE((
  "productKey" = 'video-minimax-h3'
  AND "catalogVersion" = 'hungry-cat-pov-2026-12-29.1'
  AND "inputSnapshot"->>'modelContractVersion' = "catalogVersion"
  AND "inputSnapshot" @> '{"hungryCat":"five-am-pov-v1","productKey":"video-minimax-h3","mode":"image-to-video","duration":15,"aspectRatio":"9:16","sound":true}'::jsonb
  AND "inputSnapshot"->>'resolution' IN ('768p', '2k')
  AND jsonb_typeof("inputSnapshot"->'inputAssetId') = 'string'
  AND "inputSnapshot"->>'inputAssetId' <> ''
  AND "inputSnapshot"#>'{inputIdentity,assetId}' = "inputSnapshot"->'inputAssetId'
  AND NOT ("inputSnapshot" ?| ARRAY['frontRow','videoEffectTemplate','requestKind','veoTier'])
 ), false)
 ELSE true END
);
COMMIT;
