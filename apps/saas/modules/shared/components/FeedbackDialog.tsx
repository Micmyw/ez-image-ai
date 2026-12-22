"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import {
	feedbackFieldsSchema,
	feedbackReceiptSchema,
	type feedbackInputSchema,
} from "@repo/api/modules/support/types";
import { isLocale, type Locale } from "@repo/i18n/config";
import { Button } from "@repo/ui/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/components/dialog";
import { CircleCheckIcon, SendIcon, MailIcon } from "lucide-react";
import { NextIntlClientProvider, useLocale, useMessages, useTranslations } from "next-intl";
import { useEffect, useId, useState, useRef } from "react";
import { useForm } from "react-hook-form";
import type { z } from "zod";

import {
	buildFeedbackMailto,
	copyFeedbackEmail,
	feedbackTicketSubject,
	FEEDBACK_TOPICS,
	normalizeFeedbackTopic,
	type FeedbackKind,
	type FeedbackTopic,
} from "../lib/feedback";
import { trackGenerationJourney } from "../lib/generation-journey";
import { orpcClient } from "../lib/orpc-client";

import "./feedback.css";

type FeedbackDialogProps = {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	supportEmail: string;
	initialKind?: FeedbackKind;
	initialTopic?: FeedbackTopic;
};
type FeedbackMessages = typeof import("@repo/i18n/translations/en/feedback.json").feedback;
const feedbackImports = {
	de: () =>
		import("@repo/i18n/translations/de/feedback.json").then((module) => module.default.feedback),
	en: () =>
		import("@repo/i18n/translations/en/feedback.json").then((module) => module.default.feedback),
	es: () =>
		import("@repo/i18n/translations/es/feedback.json").then((module) => module.default.feedback),
	fr: () =>
		import("@repo/i18n/translations/fr/feedback.json").then((module) => module.default.feedback),
};
const feedbackMessages = new Map<
	Locale,
	{ pending: Promise<FeedbackMessages>; value?: FeedbackMessages }
>();

export function loadFeedbackMessages(locale: string) {
	const selected = isLocale(locale) ? locale : "en";
	const cached = feedbackMessages.get(selected);
	if (cached) return cached.pending;
	const pending = feedbackImports[selected]()
		.then((value) => {
			const entry = feedbackMessages.get(selected);
			if (entry) entry.value = value;
			return value;
		})
		.catch((error: unknown) => {
			feedbackMessages.delete(selected);
			throw error;
		});
	feedbackMessages.set(selected, { pending });
	return pending;
}

/** Only the current locale's projection travels with the requested dialog. */
export function FeedbackDialog(props: FeedbackDialogProps) {
	const locale = useLocale();
	const messages = useMessages();
	const studio = useTranslations("studio");
	const entry = useTranslations("feedback");
	const [attempt, setAttempt] = useState(0);
	const [loaded, setLoaded] = useState<{
		locale: string;
		attempt: number;
		feedback?: FeedbackMessages;
		failed?: boolean;
	} | null>(null);
	const current = loaded?.locale === locale && loaded.attempt === attempt ? loaded : null;
	const feedback =
		current?.feedback ?? feedbackMessages.get(isLocale(locale) ? locale : "en")?.value;
	useEffect(() => {
		let active = true;
		loadFeedbackMessages(locale).then(
			(copy) => {
				if (active) setLoaded({ locale, attempt, feedback: copy });
			},
			() => {
				if (active) setLoaded({ locale, attempt, failed: true });
			},
		);
		return () => {
			active = false;
		};
	}, [locale, attempt]);
	if (!feedback)
		return (
			<Dialog open={props.open} onOpenChange={props.onOpenChange}>
				<DialogContent closeLabel={studio("closePanel")} className="feedback-dialog studio-theme">
					<DialogHeader>
						<DialogTitle>{entry("entry")}</DialogTitle>
						<DialogDescription aria-live="polite">
							{studio(current?.failed ? "error" : "loading")}
						</DialogDescription>
					</DialogHeader>
					{current?.failed && (
						<Button
							type="button"
							variant="secondary"
							onClick={() => setAttempt((value) => value + 1)}
						>
							{studio("retry")}
						</Button>
					)}
				</DialogContent>
			</Dialog>
		);
	return (
		<NextIntlClientProvider locale={locale} messages={{ ...messages, feedback }}>
			<FeedbackDialogContent {...props} />
		</NextIntlClientProvider>
	);
}

// Keep the stateful form mounted when its open prop changes, as before.
function FeedbackDialogContent({
	open,
	onOpenChange,
	supportEmail,
	initialKind = "idea",
	initialTopic,
}: FeedbackDialogProps) {
	const t = useTranslations("feedback");
	const id = useId();
	const form = useForm<z.infer<typeof feedbackFieldsSchema>>({
		resolver: zodResolver(feedbackFieldsSchema),
		defaultValues: { kind: initialKind, topic: initialTopic, description: "" },
	});
	const {
		register,
		watch,
		formState: { errors },
	} = form;
	const { kind, topic, accountEmail = "", description } = watch();
	const [copyStatus, setCopyStatus] = useState<"copied" | "copyFailed" | null>(null);
	const [pending, setPending] = useState(false);
	const [receipt, setReceipt] = useState<z.infer<typeof feedbackReceiptSchema> | null>(null);
	const [failure, setFailure] = useState<
		"rateLimited" | "failed" | "uncertain" | "conflict" | null
	>(null);
	const request = useRef<z.infer<typeof feedbackInputSchema> | null>(null);
	const busy = useRef(false);
	const popup = useRef<HTMLDivElement>(null);
	const done = useRef<HTMLButtonElement>(null);
	const draft = buildFeedbackMailto(
		supportEmail,
		{ kind, accountEmail, description, topic },
		{
			subjectIdea: t("subjectIdea"),
			subjectBug: t("subjectBug"),
			accountEmail: t("accountEmail"),
			description: t("description"),
		},
	);
	// Mobile keyboards may shrink the visual viewport without changing CSS vh.
	useEffect(() => {
		if (!open) return;
		const viewport = window.visualViewport;
		if (!viewport) return;
		const resize = () => {
			const panel = popup.current;
			if (!panel) return;
			panel.style.setProperty("--feedback-height", `${viewport.height}px`);
			panel.style.setProperty("--feedback-center", `${viewport.offsetTop + viewport.height / 2}px`);
		};
		resize();
		viewport.addEventListener("resize", resize);
		viewport.addEventListener("scroll", resize);
		return () => {
			viewport.removeEventListener("resize", resize);
			viewport.removeEventListener("scroll", resize);
		};
	}, [open]);
	useEffect(() => {
		if (receipt) done.current?.focus();
	}, [receipt]);

	const changeOpen = (next: boolean) => {
		if (busy.current) return;
		if (!next) {
			setCopyStatus(null);
			if (receipt) setReceipt(null);
		}
		onOpenChange(next);
	};
	const submit = form.handleSubmit(async (fields) => {
		if (busy.current || receipt) return;
		busy.current = true;
		setPending(true);
		setFailure(null);
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 20000);
		try {
			// Keep the original request after a timeout or a lost acknowledgement.
			request.current ??= { ...fields, requestKey: crypto.randomUUID() };
			const result = feedbackReceiptSchema.parse(
				await orpcClient.support.feedback(request.current, { signal: controller.signal }),
			);
			request.current = null;
			form.reset();
			setReceipt(result);
			void trackGenerationJourney({
				stage: "feedback_submitted_observed",
				...(fields.topic ? { feedbackTopic: fields.topic } : {}),
			});
		} catch (error) {
			const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
			if (code === "TOO_MANY_REQUESTS" || code === "BAD_REQUEST" || code === "FORBIDDEN") {
				request.current = null;
				setFailure(code === "TOO_MANY_REQUESTS" ? "rateLimited" : "failed");
			} else {
				setFailure(code === "CONFLICT" ? "conflict" : "uncertain");
			}
		} finally {
			clearTimeout(timeout);
			busy.current = false;
			setPending(false);
		}
	});
	const locked = pending || failure === "uncertain" || failure === "conflict";
	return (
		<Dialog open={open} onOpenChange={changeOpen}>
			<DialogContent
				ref={popup}
				closeDisabled={pending}
				closeLabel={t("close")}
				overlayProps={{ className: "feedback-backdrop z-[90] bg-black/55 backdrop-blur-[2px]" }}
				className="feedback-dialog feedback-panel studio-theme z-[91]"
			>
				{receipt ? (
					<div className="feedback-receipt" aria-live="polite">
						<CircleCheckIcon aria-hidden="true" size={40} />
						<DialogTitle>{t("sent")}</DialogTitle>
						<DialogDescription>{t("thanks")}</DialogDescription>
						<p>
							{t("reference")} <code>{receipt.ticketId}</code>
						</p>
						{receipt.hasInbox && (
							<a href={`/settings/support#feedback=${encodeURIComponent(receipt.ticketId)}`}>
								{t("supportInbox")}
							</a>
						)}
						<button
							ref={done}
							type="button"
							className="feedback-submit"
							onClick={() => changeOpen(false)}
						>
							{t("done")}
						</button>
					</div>
				) : (
					<form
						className="feedback-form"
						onSubmit={(event) => {
							event.stopPropagation();
							void submit(event);
						}}
						noValidate
					>
						<DialogHeader className="feedback-heading">
							<DialogTitle>{t("title")}</DialogTitle>
							<DialogDescription>
								{t("rewardPolicy")} {t("noAutomaticReward")}
							</DialogDescription>
						</DialogHeader>
						<div className="feedback-body">
							<div className="feedback-field">
								<div className="feedback-field-title">
									<label htmlFor={id + "-description"}>{t("description")}</label>
									<span>{description.length} / 1500</span>
								</div>
								<textarea
									id={id + "-description"}
									rows={4}
									maxLength={1500}
									required
									readOnly={locked}
									placeholder={t("descriptionPlaceholder")}
									aria-invalid={!!errors.description}
									aria-describedby={errors.description ? id + "-required" : id + "-privacy"}
									{...register("description")}
								/>
								{errors.description && (
									<p role="alert" id={id + "-required"}>
										{t("required")}
									</p>
								)}
								<p id={id + "-privacy"} className="feedback-muted">
									{t("privacy")}
								</p>
							</div>
							<div className="feedback-options">
								<div className="feedback-field">
									<label htmlFor={id + "-kind"}>{t("kind")}</label>
									<select id={id + "-kind"} disabled={locked} {...register("kind")}>
										<option value="idea">{t("idea")}</option>
										<option value="bug">{t("bug")}</option>
									</select>
								</div>
								<div className="feedback-field">
									<label htmlFor={id + "-topic"}>{t("topic")}</label>
									<select
										id={id + "-topic"}
										disabled={locked}
										{...register("topic", { setValueAs: normalizeFeedbackTopic })}
									>
										<option value="">{t("topicOptional")}</option>
										{FEEDBACK_TOPICS.map((value) => (
											<option key={value} value={value}>
												{t(`topics.${value}`)}
											</option>
										))}
									</select>
								</div>
							</div>
							<div className="feedback-field">
								<label htmlFor={id + "-email"}>{t("accountEmail")}</label>
								<input
									id={id + "-email"}
									type="email"
									autoComplete="email"
									maxLength={254}
									readOnly={locked}
									placeholder={t("emailPlaceholder")}
									aria-invalid={!!errors.accountEmail}
									aria-describedby={errors.accountEmail ? id + "-invalid" : undefined}
									{...register("accountEmail", {
										setValueAs: (value: string | undefined) => value?.trim() || undefined,
									})}
								/>
								{errors.accountEmail && (
									<p role="alert" id={id + "-invalid"}>
										{t("invalidEmail")}
									</p>
								)}
							</div>
							<details className="feedback-preview">
								<summary>{t("preview")}</summary>
								<p>
									{t("recipient")} <span className="feedback-address">{supportEmail}</span>
								</p>
								<p>
									{feedbackTicketSubject(
										kind === "bug" ? t("subjectBug") : t("subjectIdea"),
										topic,
									)}
								</p>
								<pre>
									{t("accountEmail")} {accountEmail.trim()}
									{"\n\n"}
									{t("description")}
									{"\n"}
									{description}
								</pre>
								<p>
									{t("emailObservation")} {t("screenshots")}
								</p>
								<p>{t("emailFallback")}</p>
							</details>
						</div>
						<div className="feedback-actions">
							{failure && <p role="alert">{t(failure)}</p>}
							{failure === "conflict" ? (
								<button
									type="button"
									className="feedback-submit"
									onClick={() => {
										request.current = null;
										setFailure(null);
										form.reset();
									}}
								>
									{t("startOver")}
								</button>
							) : (
								<button
									type="submit"
									className="feedback-submit"
									disabled={pending}
									aria-busy={pending}
								>
									{!pending && <SendIcon aria-hidden="true" size={17} />}
									{t(pending ? "sending" : failure === "uncertain" ? "retry" : "submit")}
								</button>
							)}
							<div className="feedback-fallback">
								<a
									href={draft}
									className="feedback-email-action"
									onClick={(event) => {
										if (pending) {
											event.preventDefault();
											return;
										}
										void trackGenerationJourney({
											stage: "feedback_email_opened",
											...(topic ? { feedbackTopic: topic } : {}),
										});
									}}
								>
									<MailIcon aria-hidden="true" size={16} />
									{t("openEmail")}
								</a>
								<button
									type="button"
									onClick={async () => {
										const copied = await copyFeedbackEmail(supportEmail, navigator.clipboard);
										setCopyStatus(copied ? "copied" : "copyFailed");
									}}
								>
									{t("copy")}
								</button>
							</div>
							{copyStatus && (
								<output className="feedback-muted block">
									<span className="feedback-address block">{supportEmail}</span>
									{t(copyStatus)}
								</output>
							)}
						</div>
					</form>
				)}
			</DialogContent>
		</Dialog>
	);
}
