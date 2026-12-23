"use client";

import { EZPIC_PRODUCT_KEYS } from "@repo/config/client";
import { ACTIVE_VIDEO_MODELS } from "@repo/config/video-models";
import { Button } from "@repo/ui/components/button";
import { Card } from "@repo/ui/components/card";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/components/dialog";
import { Input } from "@repo/ui/components/input";
import { Switch } from "@repo/ui/components/switch";
import { toastSuccess } from "@repo/ui/components/toast";
import type { orpcClient } from "@shared/lib/orpc-client";
import { orpc } from "@shared/lib/orpc-query-utils";
import { useMutation } from "@tanstack/react-query";
import { ChevronDown, Film, Images, Power, Users } from "lucide-react";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";

type Health = Awaited<ReturnType<typeof orpcClient.media.adminMediaHealth>>;
type Target = {
	scope: "GLOBAL" | "VIDEO" | "VIDEO_ACCESS" | "MODEL";
	productKey?: string;
	title: string;
	description?: string;
	allowed: boolean;
	enabled: boolean;
};

export function GenerationControls({
	data,
	fresh,
	refresh,
}: {
	data?: Health;
	fresh: boolean;
	refresh: () => Promise<void>;
}) {
	const t = useTranslations("admin.media");
	const products = useTranslations("media.create.products");
	const update = useMutation(orpc.media.setMediaRuntimeOverride.mutationOptions());
	const [change, setChange] = useState<Target | null>(null);
	const [reason, setReason] = useState("");
	const [error, setError] = useState(false);
	const request = useRef<{ reason: string; key: string } | null>(null);
	const submitting = useRef(false);
	const limits = data?.switchLimits;
	const overrides = data?.overrides ?? [];
	const scopeOn = (scope: "GENERATION" | "VIDEO" | "VIDEO_ACCESS") =>
		!overrides.some((item) => item.scope === scope && !item.enabled);
	const modelOn = (key: string) =>
		!overrides.some((item) => item.productKey === key && !item.enabled);
	const global = !!limits?.generation && scopeOn("GENERATION");
	const video = global && !!limits?.video && scopeOn("VIDEO");
	const usable = fresh && !!limits && !update.isPending;
	const groups: Target[] = [
		{
			scope: "GLOBAL",
			title: t("controls.global"),
			description: t("controls.globalHelp"),
			allowed: !!limits?.generation,
			enabled: scopeOn("GENERATION"),
		},
		{
			scope: "VIDEO",
			title: t("controls.video"),
			description: t("controls.videoHelp"),
			allowed: !!limits?.video,
			enabled: scopeOn("VIDEO"),
		},
		{
			scope: "VIDEO_ACCESS",
			title: t("controls.access"),
			description: t("controls.accessHelp"),
			allowed: !!limits?.customers,
			enabled: scopeOn("VIDEO_ACCESS"),
		},
	];
	const lists: { title: string; parent: boolean; models: Target[] }[] = [
		{
			title: t("controls.videoModels"),
			parent: video,
			models: ACTIVE_VIDEO_MODELS.map(({ productKey, label }) => ({
				scope: "MODEL",
				productKey,
				title: label,
				allowed: true,
				enabled: modelOn(productKey),
			})),
		},
		{
			title: t("controls.imageModels"),
			parent: global,
			models: EZPIC_PRODUCT_KEYS.map((key) => ({
				scope: "MODEL",
				productKey: key,
				title: products(`${key}.label`),
				allowed: !limits?.disabledImages.includes(key),
				enabled: modelOn(key),
			})),
		},
	];
	const row = (target: Target, parent: boolean) => {
		const { scope, title, description, enabled, allowed } = target;
		const Icon = scope === "GLOBAL" ? Power : scope === "VIDEO" ? Film : Users;
		const status = !allowed ? t("controls.locked") : !parent ? t("controls.paused") : null;
		return (
			<div key={target.productKey ?? scope} className="gap-3 px-4 py-3 flex items-center">
				{description && <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
				<div className="min-w-0 flex-1">
					<p className="text-sm font-medium">{title}</p>
					{description && (
						<p className="mt-1 text-xs leading-relaxed text-muted-foreground">{description}</p>
					)}
					{status && <p className="text-xs text-amber-600 dark:text-amber-400">{status}</p>}
				</div>
				<Switch
					aria-label={title}
					checked={enabled && allowed}
					disabled={!usable || !allowed}
					onCheckedChange={() => {
						request.current = null;
						setError(false);
						setReason("");
						setChange(target);
					}}
				/>
			</div>
		);
	};
	const current = change?.productKey
		? lists.flatMap((list) => list.models).find((item) => item.productKey === change.productKey)
		: groups.find((item) => item.scope === change?.scope);
	const changed = !!change && (!current?.allowed || current.enabled !== change.enabled);
	const valid = usable && !changed && reason.trim().length >= 10;
	async function save() {
		if (!valid || !change || submitting.current) return;
		const note = reason.trim();
		if (request.current?.reason !== note)
			request.current = { reason: note, key: crypto.randomUUID() };
		submitting.current = true;
		setError(false);
		try {
			await update.mutateAsync({
				scope: change.scope,
				productKey: change.productKey,
				enabled: !change.enabled,
				reason: note,
				idempotencyKey: request.current.key,
			});
			setChange(null);
			toastSuccess(t("operations.success"));
			await refresh();
		} catch {
			setError(true);
		} finally {
			submitting.current = false;
		}
	}
	return (
		<Card className="space-y-4 p-4 sm:p-6" id="generation-controls">
			<div>
				<h2 className="text-xl font-semibold">{t("controls.title")}</h2>
				<p className="mt-1 text-sm text-muted-foreground">{t("controls.help")}</p>
			</div>
			{(!limits || !fresh) && (
				<output className="text-sm block text-muted-foreground">{t("controls.stale")}</output>
			)}
			{limits && (
				<>
					<div className="divide-y rounded-xl border">
						{groups.map((target) =>
							row(target, target.scope === "GLOBAL" || (target.scope === "VIDEO" ? global : video)),
						)}
					</div>
					<div className="gap-3 lg:grid-cols-2 grid items-start">
						{lists.map(({ title, parent, models }, index) => {
							const Icon = index === 0 ? Film : Images;
							return (
								<details key={title} className="group rounded-xl border">
									<summary className="gap-2 p-4 text-sm font-medium flex cursor-pointer list-none items-center">
										<Icon aria-hidden className="size-4" />
										{title}
										<span className="text-xs ml-auto text-muted-foreground tabular-nums">
											{parent ? models.filter((item) => item.allowed && item.enabled).length : 0} /{" "}
											{models.length}
										</span>
										<ChevronDown aria-hidden className="size-4 group-open:rotate-180" />
									</summary>
									<div className="divide-y border-t">
										{models.map((target) => row(target, parent))}
									</div>
								</details>
							);
						})}
					</div>
				</>
			)}
			<Dialog
				open={!!change}
				onOpenChange={(open) => {
					if (!open && !submitting.current) setChange(null);
				}}
			>
				{change && (
					<DialogContent closeLabel={t("controls.cancel")} closeDisabled={update.isPending}>
						<DialogHeader>
							<DialogTitle>
								{t(change.enabled ? "controls.turnOff" : "controls.turnOn", { name: change.title })}
							</DialogTitle>
							<DialogDescription>{change.description ?? t("controls.modelHelp")}</DialogDescription>
						</DialogHeader>
						<form
							className="space-y-4"
							onSubmit={(event) => {
								event.preventDefault();
								void save();
							}}
						>
							<label className="space-y-2 text-sm block">
								{t("controls.reason")}
								<Input
									value={reason}
									minLength={10}
									maxLength={500}
									required
									disabled={update.isPending}
									onChange={(event) => setReason(event.target.value)}
								/>
							</label>
							{(changed || error) && (
								<p role="alert" className="text-sm text-destructive">
									{changed ? t("controls.changed") : t("operations.error")}
								</p>
							)}
							<DialogFooter>
								<Button
									type="button"
									variant="outline"
									disabled={update.isPending}
									onClick={() => setChange(null)}
								>
									{t("controls.cancel")}
								</Button>
								<Button
									type="submit"
									variant={change.enabled ? "destructive" : "primary"}
									disabled={!valid}
								>
									{update.isPending
										? t("operations.running")
										: t(
												change.enabled
													? "operations.override.disable"
													: "operations.override.enable",
											)}
								</Button>
							</DialogFooter>
						</form>
					</DialogContent>
				)}
			</Dialog>
		</Card>
	);
}
