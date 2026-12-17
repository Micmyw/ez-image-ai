import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	refCursor: 0,
	refs: [] as Array<{ current: unknown }>,
	formState: {
		isReady: true,
		isSubmitting: false,
		isSubmitSuccessful: false,
		errors: {} as { root?: { message: string } },
	},
	updateUser: vi.fn(),
	redirectTo: "",
	replace: vi.fn(),
}));

vi.mock("react", async (importOriginal) => ({
	...(await importOriginal<typeof import("react")>()),
	useEffect: vi.fn(),
	useRef: <T,>(initial: T) => {
		const index = state.refCursor++;
		state.refs[index] ??= { current: initial };
		return state.refs[index] as { current: T };
	},
}));
vi.mock("react-hook-form", () => ({
	useForm: () => ({
		control: {},
		formState: state.formState,
		clearErrors: () => {
			delete state.formState.errors.root;
		},
		setError: (_: string, error: { message: string }) => {
			state.formState.errors.root = error;
		},
		handleSubmit: (submit: (values: { name: string }) => Promise<void>) => async () => {
			state.formState.isSubmitting = true;
			try {
				await submit({ name: "Customer" });
			} finally {
				state.formState.isSubmitting = false;
				state.formState.isSubmitSuccessful = !state.formState.errors.root;
			}
		},
	}),
}));
vi.mock("@auth/hooks/use-session", () => ({
	useSession: () => ({ user: { id: "customer", name: "Customer" } }),
}));
vi.mock("@repo/auth/client", () => ({ authClient: { updateUser: state.updateUser } }));
vi.mock("next/navigation", () => ({
	useSearchParams: () => new URLSearchParams({ redirectTo: state.redirectTo, step: "invalid" }),
}));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("@repo/ui/components/button", () => ({ Button: "button" }));
vi.mock("@repo/ui/components/input", () => ({ Input: "input" }));
vi.mock("@repo/ui/components/alert", () => ({
	Alert: "alert",
	AlertDescription: "alert-description",
}));
vi.mock("@repo/ui/components/form", () => ({
	Form: "form-provider",
	FormControl: "form-control",
	FormDescription: "form-description",
	FormField: "form-field",
	FormItem: "form-item",
	FormLabel: "label",
}));
vi.mock("@settings/components/UserAvatarUpload", () => ({ UserAvatarUpload: "avatar-upload" }));

import { OnboardingForm } from "./OnboardingForm";

type Element = ReactElement<Record<string, any>>;

function elements(node: ReactNode): Element[] {
	if (Array.isArray(node)) return node.flatMap(elements);
	if (!isValidElement<Record<string, any>>(node)) return [];
	return [node, ...elements(node.props.children)];
}

function renderStep() {
	state.refCursor = 0;
	return OnboardingForm();
}

function form() {
	const node = elements(renderStep()).find((element) => element.type === "form");
	if (!node) throw new Error("Onboarding form missing");
	return node;
}

function button() {
	const node = elements(renderStep()).find((element) => element.type === "button");
	if (!node) throw new Error("Onboarding button missing");
	return node;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((accept) => {
		resolve = accept;
	});
	return { promise, resolve };
}

describe("onboarding completion feedback", () => {
	beforeEach(() => {
		state.refCursor = 0;
		state.refs = [];
		state.formState = { isReady: true, isSubmitting: false, isSubmitSuccessful: false, errors: {} };
		state.updateUser.mockReset().mockResolvedValue({ data: {}, error: null });
		state.redirectTo =
			"/create?authDraft=10000000-0000-4000-8000-000000000001&model=image-gpt-image-2";
		state.replace.mockReset();
		vi.stubGlobal("window", { location: { replace: state.replace } });
	});
	afterEach(() => vi.unstubAllGlobals());

	it("saves both fields once and stays busy through the draft navigation", async () => {
		const completion = deferred<{ data: object; error: null }>();
		state.updateUser.mockReturnValueOnce(completion.promise);
		const element = form();
		const event = { preventDefault: vi.fn() };
		const submitting = element.props.onSubmit(event);
		await element.props.onSubmit(event);
		expect(button().props.loading).toBe(true);
		expect(form().props["aria-busy"]).toBe(true);
		expect(state.updateUser).toHaveBeenCalledExactlyOnceWith({
			name: "Customer",
			onboardingComplete: true,
		});
		expect(state.replace).not.toHaveBeenCalled();
		completion.resolve({ data: {}, error: null });
		await submitting;
		expect(button().props.disabled).toBe(true);
		await form().props.onSubmit(event);
		expect(state.updateUser).toHaveBeenCalledOnce();
		expect(state.replace).toHaveBeenCalledExactlyOnceWith(state.redirectTo);
	});

	it("waits for hydration and rejects an external redirect", async () => {
		state.redirectTo = "//outside.invalid";
		state.formState.isReady = false;
		expect(button().props.disabled).toBe(true);
		await form().props.onSubmit();
		expect(state.updateUser).not.toHaveBeenCalled();
		state.formState.isReady = true;
		await form().props.onSubmit();
		expect(state.replace).toHaveBeenCalledExactlyOnceWith("/");
	});

	it.each(["response", "network"] as const)(
		"shows %s failures, stops navigation and allows a retry",
		async (failure) => {
			if (failure === "response")
				state.updateUser.mockResolvedValueOnce({
					data: null,
					error: { code: "FAILED_TO_UPDATE_USER" },
				});
			else state.updateUser.mockRejectedValueOnce(new Error("Offline"));
			await form().props.onSubmit();
			expect(state.updateUser).toHaveBeenCalledOnce();
			expect(state.replace).not.toHaveBeenCalled();
			expect(button().props.loading).toBe(false);
			expect(
				elements(renderStep()).find((element) => element.type === "alert-description")?.props
					.children,
			).toBe("onboarding.notifications.accountSetupFailed");
			await form().props.onSubmit();
			expect(state.updateUser).toHaveBeenCalledTimes(2);
			expect(state.formState.errors.root).toBeUndefined();
			expect(state.replace).toHaveBeenCalledExactlyOnceWith(state.redirectTo);
		},
	);
});
