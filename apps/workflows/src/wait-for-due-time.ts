type SleepSteps = {
	sleep(name: string, duration: string): Promise<void>;
	sleepUntil?(name: string, timestamp: Date | number): Promise<void>;
};

/** Keep the stored deadline and sleep identity; an elapsed deadline needs no wait. */
export async function waitForDueTime(step: SleepSteps, name: string, dueAt: number): Promise<void> {
	const remaining = Math.ceil(dueAt - Date.now());
	if (remaining <= 0) return;
	if (step.sleepUntil) {
		try {
			await step.sleepUntil(name, dueAt);
		} catch (error) {
			// The binding may observe a later clock. Only this wait can be satisfied by elapsed time.
			if (Date.now() < dueAt) throw error;
		}
	} else await step.sleep(name, `${remaining} milliseconds`);
}
