-- Start from video assets instead of probing an asset for every completed image upload.
CREATE INDEX CONCURRENTLY "media_upload_session_assetId_idx" ON "media_upload_session"("assetId");
