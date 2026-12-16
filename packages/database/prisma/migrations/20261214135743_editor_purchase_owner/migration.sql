-- Look up the current editor account without locking out checkout writes.
CREATE INDEX CONCURRENTLY "purchase_userId_idx" ON "purchase"("userId");
