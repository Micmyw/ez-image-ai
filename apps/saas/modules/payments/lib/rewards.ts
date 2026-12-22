export function rewardDays(streakDays: number, checkedIn: boolean) {
	const previous = Math.max(0, streakDays - Number(checkedIn));
	const start = previous - (previous % 3);
	return [1, 2, 3].map((offset) => ({
		day: start + offset,
		credits: offset === 3 ? 4 : 2,
		today: start + offset === previous + 1,
		claimed: start + offset <= streakDays,
	}));
}

export function safeInviteUrl(value: string | null, origin: string) {
	if (!value) return null;
	try {
		const url = new URL(value);
		if (
			url.origin !== origin ||
			url.username ||
			url.password ||
			url.hash ||
			url.pathname !== "/api/rewards/invite" ||
			!/^\?code=[0-9a-f]{32}$/.test(url.search)
		)
			return null;
		return url.href;
	} catch {
		return null;
	}
}
