import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	retry: vi.fn(),
	push: vi.fn(),
	click: undefined as (() => void) | undefined,
}));
vi.mock("@shared/lib/orpc-client", () => ({
	orpcClient: { media: { retryGeneration: mocks.retry } },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("next-intl", () => ({
	useTranslations: () => (key: string, values?: { credits: string }) =>
		values ? `${values.credits} credits` : key,
}));
vi.mock("@repo/ui/components/button", () => ({
	Button: ({ onClick, children }: { onClick: () => void; children: React.ReactNode }) => {
		mocks.click = onClick;
		return <button>{children}</button>;
	},
}));

import { RetryGenerationButton } from "./RetryGenerationButton";

describe("RetryGenerationButton", () => {
	it("shows the original credit cost only for credit-funded retries", () => {
		expect(
			renderToStaticMarkup(<RetryGenerationButton jobId="failed-job" credits="5" />),
		).toContain("retry · 5 credits");
		expect(
			renderToStaticMarkup(
				<RetryGenerationButton jobId="failed-job" fundingSource="IMAGE_PASS" credits="0" />,
			),
		).not.toContain("credits");
	});
	it("sends explicit image pass funding on a pass-funded retry", async () => {
		mocks.retry.mockResolvedValue({ jobId: "retry-job" });
		renderToStaticMarkup(<RetryGenerationButton jobId="failed-job" fundingSource="IMAGE_PASS" />);
		mocks.click!();
		await vi.waitFor(() =>
			expect(mocks.retry).toHaveBeenCalledWith(
				expect.objectContaining({ jobId: "failed-job", fundingSource: "IMAGE_PASS" }),
			),
		);
	});
	beforeEach(() => {
		vi.clearAllMocks();
	});
	it.each([
		new Error("Network response lost"),
		new Error("INSUFFICIENT_CREDITS"),
		Object.assign(new Error("RATE_LIMITED"), {
			code: "BAD_REQUEST",
			data: { code: "PROVIDER_UNAVAILABLE" },
		}),
	])("coalesces clicks and reuses the key after an uncertain response (%s)", async (error) => {
		let reject!: (error: Error) => void;
		mocks.retry
			.mockImplementationOnce(
				() =>
					new Promise((_resolve, fail) => {
						reject = fail;
					}),
			)
			.mockResolvedValueOnce({ jobId: "retry-job" });
		renderToStaticMarkup(<RetryGenerationButton jobId="failed-job" />);
		mocks.click!();
		mocks.click!();
		expect(mocks.retry).toHaveBeenCalledTimes(1);
		const firstRequest = mocks.retry.mock.calls[0]![0];
		reject(error);
		await new Promise((resolve) => setTimeout(resolve, 0));
		mocks.click!();
		await vi.waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/create?job=retry-job"));
		expect(mocks.retry).toHaveBeenLastCalledWith(firstRequest);
	});
	it.each([
		"INSUFFICIENT_CREDITS",
		"IMAGE_PASS_INSUFFICIENT",
		"CONCURRENT_JOB_LIMIT_REACHED",
		"PROVIDER_CONCURRENT_JOB_LIMIT_REACHED",
	])("allows a new request after the definite rejection %s has been corrected", async (code) => {
		mocks.retry
			.mockRejectedValueOnce(
				Object.assign(new Error("rejected"), { code: "BAD_REQUEST", data: { code } }),
			)
			.mockResolvedValueOnce({ jobId: "retry-job" });
		renderToStaticMarkup(<RetryGenerationButton jobId="failed-job" />);
		mocks.click!();
		await new Promise((resolve) => setTimeout(resolve, 0));
		mocks.click!();
		await vi.waitFor(() => expect(mocks.push).toHaveBeenCalled());
		expect(mocks.retry.mock.calls[1]![0].idempotencyKey).not.toBe(
			mocks.retry.mock.calls[0]![0].idempotencyKey,
		);
	});
});
