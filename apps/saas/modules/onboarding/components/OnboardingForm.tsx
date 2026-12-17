"use client";

import { useSession } from "@auth/hooks/use-session";
import { zodResolver } from "@hookform/resolvers/zod";
import { authClient } from "@repo/auth/client";
import { Alert, AlertDescription } from "@repo/ui/components/alert";
import { Button } from "@repo/ui/components/button";
import {
	Form,
	FormControl,
	FormDescription,
	FormField,
	FormItem,
	FormLabel,
} from "@repo/ui/components/form";
import { Input } from "@repo/ui/components/input";
import { UserAvatarUpload } from "@settings/components/UserAvatarUpload";
import { getSafeRedirectPath } from "@shared/lib/redirect";
import { ArrowRightIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import { useSearchParams } from "next/navigation";
import { type BaseSyntheticEvent, useEffect, useRef } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";

const formSchema = z.object({
	name: z.string(),
});

export function OnboardingForm() {
	const redirectTo = useSearchParams().get("redirectTo");
	const t = useTranslations();
	const { user } = useSession();
	const submissionInFlight = useRef(false);
	const form = useForm({
		resolver: zodResolver(formSchema),
		defaultValues: {
			name: user?.name ?? "",
		},
	});

	useEffect(() => {
		if (user && !form.getFieldState("name").isDirty) {
			form.setValue("name", user.name ?? "");
		}
	}, [user]); // oxlint-disable-line eslint-plugin-react-hooks/exhaustive-deps

	const submitForm = form.handleSubmit(async ({ name }) => {
		form.clearErrors("root");

		try {
			const { error } = await authClient.updateUser({
				name,
				onboardingComplete: true,
			});
			if (error) throw error;

			// Use a fresh server session for the saved draft. Invalidating the
			// entire app here also rerenders this completed page and redirects home.
			window.location.replace(getSafeRedirectPath(redirectTo));
		} catch {
			form.setError("root", {
				type: "server",
				message: t("onboarding.notifications.accountSetupFailed"),
			});
		}
	});

	const { isReady, isSubmitting, isSubmitSuccessful } = form.formState;
	const busy = isSubmitting || isSubmitSuccessful;
	const onSubmit = async (event?: BaseSyntheticEvent) => {
		event?.preventDefault();
		if (!isReady || !user || busy || submissionInFlight.current) return;
		submissionInFlight.current = true;
		try {
			await submitForm(event);
		} finally {
			submissionInFlight.current = false;
		}
	};

	return (
		<div>
			<h1 className="font-bold text-xl md:text-2xl">{t("onboarding.title")}</h1>
			<p className="mt-2 mb-6 text-foreground/60">{t("onboarding.message")}</p>
			<Form {...form}>
				<form className="gap-8 flex flex-col items-stretch" onSubmit={onSubmit} aria-busy={busy}>
					{form.formState.errors.root?.message && (
						<Alert variant="error">
							<AlertDescription>{form.formState.errors.root.message}</AlertDescription>
						</Alert>
					)}
					<FormField
						control={form.control}
						name="name"
						render={({ field }) => (
							<FormItem>
								<FormLabel>{t("onboarding.account.name")}</FormLabel>
								<FormControl>
									<Input {...field} />
								</FormControl>
							</FormItem>
						)}
					/>

					<FormItem className="gap-4 flex items-center justify-between">
						<div>
							<FormLabel>{t("onboarding.account.avatar")}</FormLabel>

							<FormDescription>{t("onboarding.account.avatarDescription")}</FormDescription>
						</div>
						<FormControl>
							<UserAvatarUpload
								onSuccess={() => {
									return;
								}}
								onError={() => {
									return;
								}}
							/>
						</FormControl>
					</FormItem>

					<Button type="submit" loading={busy} disabled={!isReady || !user || busy}>
						{t("onboarding.continue")}
						<ArrowRightIcon className="ml-2 size-4" />
					</Button>
				</form>
			</Form>
		</div>
	);
}
