"use client";

import { useAuthErrorMessages } from "@auth/hooks/errors-messages";
import { loadAuthClient, preloadAuthClient } from "@auth/lib/auth-client";
import { config } from "@config";
import { zodResolver } from "@hookform/resolvers/zod";
import { Alert, AlertTitle } from "@repo/ui/components/alert";
import { Button } from "@repo/ui/components/button";
import {
	Form,
	FormControl,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "@repo/ui/components/form";
import {
	InputOTP,
	InputOTPGroup,
	InputOTPSeparator,
	InputOTPSlot,
} from "@repo/ui/components/input-otp";
import { useRouter } from "@shared/hooks/router";
import { getSafeRedirectPath } from "@shared/lib/redirect";
import { AlertTriangleIcon, ArrowLeftIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { type BaseSyntheticEvent, useRef } from "react";
import { useForm } from "react-hook-form";
import * as z from "zod";

const formSchema = z.object({
	code: z.string().min(6).max(6),
});

export function OtpForm() {
	const t = useTranslations();
	const router = useRouter();
	const { getAuthErrorMessage } = useAuthErrorMessages();
	const searchParams = useSearchParams();
	const submissionInFlight = useRef(false);

	const invitationId = searchParams.get("invitationId");
	const redirectTo = searchParams.get("redirectTo");

	const redirectPath = invitationId
		? `/organization-invitation/${invitationId}`
		: getSafeRedirectPath(redirectTo, config.redirectAfterSignIn);

	const form = useForm({
		resolver: zodResolver(formSchema),
		defaultValues: {
			code: "",
		},
	});

	const submitForm = form.handleSubmit(async ({ code }) => {
		try {
			const authClient = await loadAuthClient();
			const { error } = await authClient.twoFactor.verifyTotp({
				code,
			});

			if (error) {
				throw error;
			}

			router.replace(redirectPath);
		} catch (e) {
			form.setError("root", {
				message: getAuthErrorMessage(
					e && typeof e === "object" && "code" in e ? (e.code as string) : undefined,
				),
			});
		}
	});

	const onSubmit = async (event?: BaseSyntheticEvent) => {
		event?.preventDefault();
		if (submissionInFlight.current) return;
		submissionInFlight.current = true;
		try {
			await submitForm(event);
		} finally {
			submissionInFlight.current = false;
		}
	};

	return (
		<>
			<h1 className="font-bold text-xl md:text-2xl">{t("auth.verify.title")}</h1>
			<p className="mt-1 mb-4 text-foreground/60">{t("auth.verify.message")}</p>

			<Form {...form}>
				<form
					className="gap-4 flex flex-col items-stretch"
					onSubmit={onSubmit}
					onFocusCapture={preloadAuthClient}
					onPointerEnter={preloadAuthClient}
					aria-busy={form.formState.isSubmitting}
				>
					{form.formState.errors.root && (
						<Alert variant="error">
							<AlertTriangleIcon />
							<AlertTitle>{form.formState.errors.root.message}</AlertTitle>
						</Alert>
					)}

					<FormField
						control={form.control}
						name="code"
						render={({ field }) => (
							<FormItem>
								<FormLabel>{t("auth.verify.code")}</FormLabel>
								<FormControl>
									<InputOTP
										maxLength={6}
										{...field}
										autoComplete="one-time-code"
										disabled={form.formState.isSubmitting}
										onChange={(value) => {
											field.onChange(value);
											if (value.length === 6) void onSubmit();
										}}
									>
										<InputOTPGroup>
											<InputOTPSlot className="size-10 text-lg" index={0} />
											<InputOTPSlot className="size-10 text-lg" index={1} />
											<InputOTPSlot className="size-10 text-lg" index={2} />
										</InputOTPGroup>
										<InputOTPSeparator className="opacity-40" />
										<InputOTPGroup>
											<InputOTPSlot className="size-10 text-lg" index={3} />
											<InputOTPSlot className="size-10 text-lg" index={4} />
											<InputOTPSlot className="size-10 text-lg" index={5} />
										</InputOTPGroup>
									</InputOTP>
								</FormControl>
								<FormMessage />
							</FormItem>
						)}
					/>

					<Button loading={form.formState.isSubmitting}>{t("auth.verify.submit")}</Button>
				</form>
			</Form>

			<div className="mt-6 text-sm text-center">
				<Link prefetch={false} href="/login">
					<ArrowLeftIcon className="mr-1 size-4 inline align-middle" />
					{t("auth.verify.backToSignin")}
				</Link>
			</div>
		</>
	);
}
