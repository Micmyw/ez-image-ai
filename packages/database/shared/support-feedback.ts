export type FeedbackTicketInput = {
	userId: string | null;
	requestKey: string;
	subject: string;
	body: string;
	email: string | null;
	guestHash: string | null;
};

// Ordinary customer request keys cannot contain a slash. A separate, globally unique
// key prevents an uncertain retry across sign-in from becoming a second ticket.
export function feedbackTicketData(input: FeedbackTicketInput) {
	return {
		subject: input.subject,
		body: input.body,
		requestKey: `feedback/${input.requestKey}`,
		feedbackKey: input.requestKey,
		feedbackEmail: input.email,
		guestHash: input.guestHash,
	};
}

export type TicketInput = {
	subject: string;
	body: string;
	requestKey: string;
	organizationId?: string;
	feedbackKey?: string;
	feedbackEmail?: string | null;
	guestHash?: string | null;
};

export function guestFeedbackWindow(subjectHash: string) {
	const duration = 10 * 60_000;
	const start = Math.floor(Date.now() / duration) * duration;
	return {
		action: "support:feedback",
		subjectHash,
		windowStart: new Date(start),
		windowEnd: new Date(start + duration),
		limit: 3n,
	};
}
