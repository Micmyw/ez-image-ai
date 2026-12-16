type SleepSteps = {
	sleepUntil(name: string, timestamp: Date | number): Promise<void>;
};

/** Keep the stored deadline and sleep identity; an elapsed deadline needs no wait. */
export async function waitForDueTime(step: SleepSteps, name: string, dueAt: number): Promise<void> {
	if (Date.now() >= dueAt) return;
	try {
		await step.sleepUntil(name, dueAt);
	} catch (error) {
		// The binding may observe a later clock. Only this wait can be satisfied by elapsed time.
		if (Date.now() < dueAt) throw error;
	}
}
