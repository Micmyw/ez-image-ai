"use client";

import { useSession } from "@auth/hooks/use-session";
import { zodResolver } from "@hookform/resolvers/zod";
import { useActiveOrganization } from "@organizations/hooks/use-active-organization";
import type { supportTicketDetailSchema } from "@repo/api/modules/support/types";
import { Button } from "@repo/ui/components/button";
import { Card } from "@repo/ui/components/card";
import { Input } from "@repo/ui/components/input";
import { Textarea } from "@repo/ui/components/textarea";
import {
	FEEDBACK_TOPICS,
	feedbackTicketSubject,
	normalizeFeedbackTopic,
	type FeedbackTopic,
} from "@shared/lib/feedback";
import { trackGenerationJourney } from "@shared/lib/generation-journey";
import { orpcClient } from "@shared/lib/orpc-client";
import { orpc } from "@shared/lib/orpc-query-utils";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";

type TicketDetail = z.infer<typeof supportTicketDetailSchema>;
const ticketFormSchema = z.object({
	subject: z.string().trim().min(1).max(200),
	body: z.string().trim().min(1).max(5000),
});
const replyFormSchema = ticketFormSchema.pick({ body: true });
type TicketForm = z.infer<typeof ticketFormSchema>;

function useSupportSubmission<T>(execute: (input: T & { requestKey: string }) => Promise<unknown>) {
	const busy = useRef(false);
	const request = useRef<(T & { requestKey: string }) | null>(null);
	const uncertainRequest = useRef(false);
	const [uncertain, setUncertain] = useState(false);
	const mutation = useMutation({ mutationFn: execute, retry: false });
	return {
		...mutation,
		uncertain,
		locked: mutation.isPending || uncertain,
		submit: async (input: T) => {
			if (busy.current || uncertainRequest.current) return false;
			busy.current = true;
			request.current ??= { ...structuredClone(input), requestKey: crypto.randomUUID() };
			try {
				await mutation.mutateAsync(request.current);
				request.current = null;
				return true;
			} catch (error) {
				const code =
					error && typeof error === "object" && "code" in error ? String(error.code) : "UNKNOWN";
				if (
					["BAD_REQUEST", "FORBIDDEN", "UNAUTHORIZED", "NOT_FOUND", "TOO_MANY_REQUESTS"].includes(
						code,
					)
				)
					request.current = null;
				else {
					uncertainRequest.current = true;
					setUncertain(true);
				}
				return false;
			} finally {
				busy.current = false;
			}
		},
	};
}

export function TicketMessages({ ticket }: { ticket: TicketDetail }) {
	const t = useTranslations("support");
	return (
		<div className="space-y-4">
			<div>
				<h3 className="text-lg font-semibold">{ticket.subject}</h3>
				<p className="mt-1 text-xs text-muted-foreground">
					{ticket.id} · {t(`statuses.${ticket.status}`)}
				</p>
			</div>
			<ol className="space-y-3">
				{ticket.messages.map((message) => (
					<li className="p-4 rounded-lg border" key={message.id}>
						<div className="gap-2 text-xs flex flex-wrap justify-between text-muted-foreground">
							<span>{t(`authors.${message.authorType}`)}</span>
							<time dateTime={message.createdAt}>{message.createdAt}</time>
						</div>
						<p className="mt-3 text-sm break-words whitespace-pre-wrap">{message.body}</p>
					</li>
				))}
			</ol>
		</div>
	);
}

export function SupportWorkspace() {
	const { user } = useSession();
	const { activeOrganization } = useActiveOrganization();
	if (!user || user.isAnonymous) return null;
	return (
		<SupportWorkspaceContent
			key={JSON.stringify([user.id, activeOrganization?.id ?? null])}
			ownerId={user.id}
			activeOrganization={activeOrganization}
		/>
	);
}

function SupportWorkspaceContent({
	ownerId,
	activeOrganization,
}: {
	ownerId: string;
	activeOrganization: { id: string; name: string } | null;
}) {
	const t = useTranslations("support");
	const queryClient = useQueryClient();
	const [organizationScope, setOrganizationScope] = useState(false);
	const [page, setPage] = useState(1);
	const [selected, setSelected] = useState<string | null>(null);
	const [feedbackTopic, setFeedbackTopic] = useState<FeedbackTopic | undefined>();
	const pendingReceipt = useRef<string | null>(null);
	const receiptPanel = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (typeof window === "undefined") return;
		const url = new URL(window.location.href);
		setFeedbackTopic(normalizeFeedbackTopic(url.searchParams.get("feedbackTopic")));
		pendingReceipt.current = new URLSearchParams(url.hash.slice(1)).get("feedback");
	}, []);
	const organizationId = organizationScope ? activeOrganization?.id : undefined;
	const scope = JSON.stringify([ownerId, organizationId ?? null]);
	const currentScope = useRef(scope);
	currentScope.current = scope;
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);
	const listScopeKey = [
		...orpc.support.list.key(),
		{ ownerId, organizationId: organizationId ?? null },
	];
	const detailKey = (ticketId: string) => [
		...orpc.support.get.key(),
		{ ownerId, organizationId: organizationId ?? null, ticketId },
	];
	const tickets = useQuery(
		orpc.support.list.queryOptions({
			queryKey: [...listScopeKey, { page, pageSize: 20 }],
			input: { page, pageSize: 20, ...(organizationId ? { organizationId } : {}) },
			retry: false,
		}),
	);
	const detail = useQuery(
		orpc.support.get.queryOptions({
			queryKey: detailKey(selected ?? ""),
			input: { ticketId: selected ?? "" },
			enabled: Boolean(selected),
			retry: false,
		}),
	);
	useEffect(() => {
		// A fragment can only select a ticket already present in this owner's personal inbox.
		const id = pendingReceipt.current;
		if (!id) return;
		if (organizationId || page !== 1 || (selected && selected !== id)) {
			pendingReceipt.current = null;
			return;
		}
		if (
			!tickets.data?.items.some(
				(item) => item.id === id && item.createdByUserId === ownerId && !item.organizationId,
			)
		)
			return;
		if (!selected) setSelected(id);
		else if (detail.data?.id === id) {
			pendingReceipt.current = null;
			receiptPanel.current?.focus({ preventScroll: true });
			receiptPanel.current?.scrollIntoView({ block: "start" });
		}
	}, [tickets.data, ownerId, organizationId, page, selected, detail.data?.id]);
	const publishConfirmedTicket = async (ticket: TicketDetail) => {
		const isCurrent = () =>
			mounted.current &&
			currentScope.current === scope &&
			ticket.createdByUserId === ownerId &&
			ticket.organizationId === (organizationId ?? null);
		if (!isCurrent()) return false;
		const queryKey = detailKey(ticket.id);
		// A slower GET must not replace this confirmed write with an older conversation.
		await queryClient.cancelQueries({ queryKey, exact: true });
		if (!isCurrent()) return false;
		queryClient.setQueryData<TicketDetail>(queryKey, (previous) =>
			previous && Date.parse(previous.updatedAt) > Date.parse(ticket.updatedAt) ? previous : ticket,
		);
		// List refresh failure does not make an acknowledged write uncertain.
		void queryClient.invalidateQueries({ queryKey: listScopeKey }).catch(() => undefined);
		return true;
	};
	const form = useForm<TicketForm>({
		resolver: zodResolver(ticketFormSchema),
		defaultValues: { subject: "", body: "" },
	});
	const create = useSupportSubmission<TicketForm & { organizationId?: string }>(async (input) => {
		const result = await orpcClient.support.create(input);
		void trackGenerationJourney({
			stage: "feedback_submitted_observed",
			...(feedbackTopic ? { feedbackTopic } : {}),
		});
		if (await publishConfirmedTicket(result.ticket)) setSelected(result.ticket.id);
	});
	return (
		<div className="space-y-6">
			<header>
				<h1 className="text-2xl font-semibold">{t("title")}</h1>
				<p className="mt-2 text-sm text-muted-foreground">{t("description")}</p>
			</header>
			<Card className="space-y-4 p-6">
				<h2 className="text-lg font-semibold">{t("newTicket")}</h2>
				<p className="text-sm text-muted-foreground">{t("privacyHint")}</p>
				{activeOrganization && (
					<label className="gap-2 text-sm flex items-center">
						<input
							type="checkbox"
							checked={organizationScope}
							disabled={create.locked}
							onChange={(event) => {
								setOrganizationScope(event.target.checked);
								setPage(1);
								setSelected(null);
							}}
						/>
						<span>{t("organizationScope", { organization: activeOrganization.name })}</span>
					</label>
				)}
				<form
					className="space-y-4"
					onSubmit={form.handleSubmit(async (input) => {
						if (
							await create.submit({
								...input,
								subject: feedbackTicketSubject(input.subject, feedbackTopic),
								...(organizationId ? { organizationId } : {}),
							})
						)
							form.reset();
					})}
				>
					<fieldset disabled={create.locked} className="space-y-4">
						<label className="space-y-1 text-sm block">
							<span>{t("feedbackTopic")}</span>
							<select
								className="p-2 w-full rounded-md border"
								value={feedbackTopic ?? ""}
								onChange={(event) => setFeedbackTopic(normalizeFeedbackTopic(event.target.value))}
							>
								<option value="">{t("feedbackTopicOptional")}</option>
								{FEEDBACK_TOPICS.map((topic) => (
									<option key={topic} value={topic}>
										{t(`feedbackTopics.${topic}`)}
									</option>
								))}
							</select>
						</label>
						<label className="space-y-1 text-sm block">
							<span>{t("subject")}</span>
							<Input required maxLength={200} {...form.register("subject")} />
						</label>
						<label className="space-y-1 text-sm block">
							<span>{t("message")}</span>
							<Textarea rows={5} required maxLength={5000} {...form.register("body")} />
						</label>
					</fieldset>
					{Object.keys(form.formState.errors).length > 0 && (
						<p role="alert" className="text-sm text-destructive">
							{t("invalid")}
						</p>
					)}
					{create.error && (
						<p role="alert" className="text-sm text-destructive">
							{t(create.uncertain ? "uncertain" : "error")}
						</p>
					)}
					{create.isSuccess && (
						<p aria-live="polite" className="text-sm">
							{t("created")}
						</p>
					)}
					<Button type="submit" disabled={create.locked}>
						{t(create.isPending ? "sending" : "create")}
					</Button>
				</form>
			</Card>
			<div className="gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] grid items-start">
				<Card className="space-y-4 p-6">
					<div className="gap-3 flex items-center justify-between">
						<h2 className="text-lg font-semibold">{t("history")}</h2>
						<Button
							size="sm"
							variant="outline"
							disabled={tickets.isFetching}
							onClick={() => tickets.refetch()}
						>
							{t("refresh")}
						</Button>
					</div>
					{tickets.isPending && (
						<p aria-live="polite" className="text-sm">
							{t("loading")}
						</p>
					)}
					{tickets.error && (
						<p role="alert" className="text-sm text-destructive">
							{t("error")}
						</p>
					)}
					{tickets.data?.items.length === 0 && (
						<p className="text-sm text-muted-foreground">{t("empty")}</p>
					)}
					<ul className="space-y-2">
						{tickets.data?.items.map((ticket) => (
							<li key={ticket.id}>
								<button
									type="button"
									className={`space-y-1 p-3 w-full rounded-lg border text-left hover:bg-muted ${selected === ticket.id ? "border-primary" : ""}`}
									aria-pressed={selected === ticket.id}
									onClick={() => setSelected(ticket.id)}
								>
									<span className="font-medium block break-words">{ticket.subject}</span>
									<span className="text-xs block text-muted-foreground">
										{t(`statuses.${ticket.status}`)} · {ticket.updatedAt}
									</span>
								</button>
							</li>
						))}
					</ul>
					<div className="gap-3 flex justify-between">
						<Button
							size="sm"
							variant="outline"
							disabled={page <= 1}
							onClick={() => setPage(page - 1)}
						>
							{t("previous")}
						</Button>
						<Button
							size="sm"
							variant="outline"
							disabled={!tickets.data || page * 20 >= tickets.data.total}
							onClick={() => setPage(page + 1)}
						>
							{t("next")}
						</Button>
					</div>
				</Card>
				<Card className="space-y-5 p-6">
					{!selected && <p className="text-sm text-muted-foreground">{t("selectTicket")}</p>}
					{selected && detail.isPending && (
						<p aria-live="polite" className="text-sm">
							{t("loading")}
						</p>
					)}
					{detail.error && (
						<p role="alert" className="text-sm text-destructive">
							{t("error")}
						</p>
					)}
					{detail.data && (
						<>
							<div tabIndex={-1} ref={receiptPanel} className="scroll-mt-24">
								<TicketMessages ticket={detail.data} />
							</div>
							<CustomerReply
								key={detail.data.id}
								ticketId={detail.data.id}
								onConfirmed={publishConfirmedTicket}
								refresh={async () => {
									await Promise.all([detail.refetch(), tickets.refetch()]);
								}}
							/>
						</>
					)}
				</Card>
			</div>
		</div>
	);
}

function CustomerReply({
	ticketId,
	onConfirmed,
	refresh,
}: {
	ticketId: string;
	onConfirmed: (ticket: TicketDetail) => Promise<boolean>;
	refresh: () => Promise<unknown>;
}) {
	const t = useTranslations("support");
	const form = useForm<z.infer<typeof replyFormSchema>>({
		resolver: zodResolver(replyFormSchema),
		defaultValues: { body: "" },
	});
	const reply = useSupportSubmission<{ ticketId: string; body: string }>(async (input) => {
		const result = await orpcClient.support.reply(input);
		if (result.ticket.id === ticketId) await onConfirmed(result.ticket);
	});
	return (
		<form
			className="space-y-3"
			onSubmit={form.handleSubmit(async ({ body }) => {
				if (await reply.submit({ ticketId, body })) {
					form.reset();
				}
			})}
		>
			<label className="space-y-1 text-sm block">
				<span>{t("reply")}</span>
				<Textarea
					required
					rows={4}
					maxLength={5000}
					disabled={reply.locked}
					{...form.register("body")}
				/>
			</label>
			{form.formState.errors.body && (
				<p role="alert" className="text-sm text-destructive">
					{t("invalid")}
				</p>
			)}
			{reply.error && (
				<p role="alert" className="text-sm text-destructive">
					{t(reply.uncertain ? "uncertain" : "error")}
				</p>
			)}
			{reply.isSuccess && (
				<p aria-live="polite" className="text-sm">
					{t("replied")}
				</p>
			)}
			<Button type="submit" disabled={reply.locked}>
				{t(reply.isPending ? "sending" : "sendReply")}
			</Button>
			<Button type="button" variant="outline" onClick={refresh}>
				{t("refresh")}
			</Button>
		</form>
	);
}
