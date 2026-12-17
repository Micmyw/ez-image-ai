"use client";

import { GUEST_UPLOAD_MAX_BYTES } from "@repo/config/guest-trial";
import { useEffect, useRef, useState } from "react";

import {
	prepareGuestDraftUpload,
	type GuestDraftUploadCheckpoint,
	type GuestUploadPreparationInput,
} from "./guest-draft-client";

interface PreparationSession {
	file: File;
	checkpoint: GuestDraftUploadCheckpoint | null;
	started: boolean;
	sealedReported: boolean;
	inFlight: Promise<GuestDraftUploadCheckpoint> | null;
}

/** Each selected File has one attempt, even while an older File resolves out of order. */
export function createGuestPreparationController(
	prepare: typeof prepareGuestDraftUpload = prepareGuestDraftUpload,
) {
	let current: PreparationSession | null = null;
	let preparationTail: Promise<void> | null = null;
	let retryAt = 0;
	return {
		retryAt: () => retryAt,
		select(file: File | null) {
			if (current?.file === file) return current;
			current = file
				? { file, checkpoint: null, started: false, sealedReported: false, inFlight: null }
				: null;
			return current;
		},
		read: () => current,
		setCheckpoint(checkpoint: GuestDraftUploadCheckpoint, file: File) {
			if (current?.file === file) current.checkpoint = checkpoint;
		},
		ensure(
			{
				consumeTurnstileToken,
				...input
			}: Omit<GuestUploadPreparationInput, "checkpoint" | "onCheckpoint" | "turnstileToken"> & {
				consumeTurnstileToken: () => string;
			},
			callbacks: {
				onChange?: () => void;
				onSealed?: (checkpoint: GuestDraftUploadCheckpoint) => void;
				onStart?: () => void;
			} = {},
		) {
			const session = current;
			if (!session || session.file !== input.file)
				return Promise.reject(new Error("GUEST_UPLOAD_REPLACED"));
			if (session.inFlight) return session.inFlight;
			// A sealed selection needs only a fresh expiry and request-identity check.
			// Avoid starting another preparation and rerendering a sealed selection.
			const { checkpoint } = session;
			if (
				checkpoint?.receipt &&
				checkpoint.capabilityVersion === input.capabilityVersion &&
				checkpoint.preparedFile.size <= (input.maximumBytes ?? GUEST_UPLOAD_MAX_BYTES)
			)
				return Date.parse(checkpoint.receipt.expiresAt) > Date.now()
					? Promise.resolve(checkpoint)
					: Promise.reject(new Error("GUEST_UPLOAD_SESSION_EXPIRED"));
			session.started = true;
			const active = () => current === session;
			const previousPreparation = preparationTail;
			const begin = async () => {
				// Local previews can change immediately. The next server upload waits for
				// the older immutable attempt to finish sealing under the bounded upload limit.
				if (previousPreparation) await previousPreparation;
				if (!active()) throw new Error("GUEST_UPLOAD_REPLACED");
				// A replacement can already be waiting behind a rate-limited transfer.
				if (retryAt > Date.now()) throw new Error("GUEST_UPLOAD_RATE_LIMITED");
				const turnstileToken = session.checkpoint?.receipt ? "" : consumeTurnstileToken();
				if (!session.checkpoint?.receipt && !turnstileToken)
					throw new Error("GUEST_TURNSTILE_REQUIRED");
				return prepare({
					...input,
					turnstileToken,
					checkpoint: session.checkpoint,
					onCheckpoint(checkpoint) {
						session.checkpoint = checkpoint;
						if (checkpoint.retryUploadAt) retryAt = checkpoint.retryUploadAt;
						if (active() || checkpoint.retryUploadAt) callbacks.onChange?.();
					},
					onUploadStart() {
						if (active()) callbacks.onStart?.();
					},
				});
			};
			const operation = begin()
				.then((checkpoint) => {
					if (!active()) throw new Error("GUEST_UPLOAD_REPLACED");
					if (!session.sealedReported) {
						session.sealedReported = true;
						callbacks.onSealed?.(checkpoint);
					}
					return checkpoint;
				})
				.finally(() => {
					session.inFlight = null;
					if (active()) callbacks.onChange?.();
				});
			session.inFlight = operation;
			preparationTail = operation.then(
				() => undefined,
				() => undefined,
			);
			callbacks.onChange?.();
			return operation;
		},
	};
}

export function useGuestUploadPreparation(input: {
	file: File | null;
	enabled: boolean;
	uploadRetryAt?: number;
	capabilityVersion?: string;
	productKey?: GuestUploadPreparationInput["productKey"];
	maximumBytes: number;
	journey?: GuestUploadPreparationInput["journey"];
	turnstileToken: string;
	consumeTurnstileToken: () => string;
	onUploadStarted?: () => void;
	onSealed?: (checkpoint: GuestDraftUploadCheckpoint) => void;
	onError?: (error: unknown) => void;
}) {
	const [revision, setRevision] = useState(0);
	const mounted = useRef(true);
	const controllerRef = useRef<ReturnType<typeof createGuestPreparationController> | null>(null);
	controllerRef.current ??= createGuestPreparationController();
	const controller = controllerRef.current;
	const selected = controller.select(input.file);
	// A new selection may be deferred. A recovery probe must still discover
	// whether an earlier transfer sealed, even when the current window is full.
	const deferred = !selected?.checkpoint && !selected?.inFlight ? input.uploadRetryAt : undefined;
	const retryAt = Math.max(controller.retryAt(), deferred ?? 0);
	const rateLimited = retryAt > 0 && retryAt > Date.now() && !selected?.checkpoint?.receipt;
	useEffect(() => {
		if (!rateLimited) return;
		const timer = setTimeout(() => setRevision((value) => value + 1), retryAt - Date.now() + 25);
		return () => clearTimeout(timer);
	}, [rateLimited, retryAt]);
	const optionsRef = useRef(input);
	optionsRef.current = input;
	function ensurePrepared() {
		const options = optionsRef.current;
		const session = controller.read();
		if (!options.file || !options.capabilityVersion || !options.productKey || !options.enabled)
			return Promise.reject(new Error("GUEST_CAPABILITY_UNAVAILABLE"));
		if (session?.inFlight) return session.inFlight;
		if (rateLimited) return Promise.reject(new Error("GUEST_UPLOAD_RATE_LIMITED"));
		return controller.ensure(
			{
				file: options.file,
				capabilityVersion: options.capabilityVersion,
				productKey: options.productKey,
				maximumBytes: options.maximumBytes,
				consumeTurnstileToken: () => optionsRef.current.consumeTurnstileToken(),
				journey: options.journey,
			},
			{
				onChange: () => {
					if (mounted.current) setRevision((value) => value + 1);
				},
				onStart: () => {
					if (mounted.current) options.onUploadStarted?.();
				},
				onSealed: (checkpoint) => {
					if (mounted.current) options.onSealed?.(checkpoint);
				},
			},
		);
	}
	const ensureRef = useRef(ensurePrepared);
	ensureRef.current = ensurePrepared;
	useEffect(() => {
		const session = controller.read();
		if (
			!session ||
			session.started ||
			// After a refusal, restore Generate without sending a photo on a timer.
			deferred ||
			rateLimited ||
			!input.enabled ||
			!input.capabilityVersion ||
			!input.productKey ||
			!input.turnstileToken
		)
			return;
		void ensureRef.current().catch((error) => {
			if (!mounted.current || controller.read() !== session) return;
			optionsRef.current.onError?.(error);
		});
	}, [
		controller,
		deferred,
		rateLimited,
		input.file,
		input.enabled,
		input.capabilityVersion,
		input.productKey,
		input.turnstileToken,
	]);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);
	return {
		rateLimited,
		retryAt: controller.retryAt,
		checkpoint: controller.read()?.checkpoint ?? null,
		inFlight: Boolean(controller.read()?.inFlight),
		started: controller.read()?.started ?? false,
		ensurePrepared,
		setCheckpoint: (checkpoint: GuestDraftUploadCheckpoint, file: File) =>
			controller.setCheckpoint(checkpoint, file),
		// Read at the request boundary, not from a render captured before early preparation completed.
		getCheckpoint: () => controller.read()?.checkpoint ?? null,
		invalidate: () => controller.select(null),
		revision,
	};
}
