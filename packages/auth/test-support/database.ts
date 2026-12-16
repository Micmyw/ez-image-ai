const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

export function assertSafeTestDatabaseUrl() {
	if (!TEST_DATABASE_URL) {
		throw new Error("TEST_DATABASE_URL is required");
	}

	const parsed = new URL(TEST_DATABASE_URL);
	const safeDatabase =
		parsed.pathname === "/ai_media_foundation_test" ||
		/^\/ezpic_[a-z0-9_]+_test$/.test(parsed.pathname);
	if (parsed.hostname !== "127.0.0.1" || parsed.port !== "55432" || !safeDatabase) {
		throw new Error(
			"TEST_DATABASE_URL must target 127.0.0.1:55432/ai_media_foundation_test or a dedicated ezpic_*_test database",
		);
	}

	if (process.env.DATABASE_URL === TEST_DATABASE_URL) {
		throw new Error("TEST_DATABASE_URL must not equal DATABASE_URL");
	}

	return TEST_DATABASE_URL;
}
