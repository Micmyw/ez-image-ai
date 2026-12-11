"use client";

import { createContext, useContext, useEffect, useRef } from "react";

import type { GeneratorMode } from "./generator-navigation";

export type SignInDraftSaver = (destination: URL) => void | Promise<void>;

export const GenerationModeContext = createContext<{
	mode: GeneratorMode;
	selectMode: (mode: GeneratorMode) => void;
	preloadMode?: (mode: GeneratorMode) => void;
	registerSignInDraft: (save: SignInDraftSaver) => () => void;
	prepareSignIn: (destination: string) => Promise<string>;
} | null>(null);

export const useGenerationMode = () => useContext(GenerationModeContext);

/** Flush both mounted drafts only for an explicit sign-in from this workspace. */
export function useGeneratorSignInDraft(save: SignInDraftSaver) {
	const register = useGenerationMode()?.registerSignInDraft;
	useEffect(() => register?.(save), [register, save]);
}

const TOOL_DRAFT_SIGN_IN = "ezpic:tool-draft-sign-in";

/** Let a mounted tool save its private draft before a header sign-in navigates away. */
export function requestToolDraftSignIn(): boolean {
	return !window.dispatchEvent(new Event(TOOL_DRAFT_SIGN_IN, { cancelable: true }));
}

export function useToolDraftSignIn(action: (() => void) | null) {
	const current = useRef(action);
	current.current = action;
	const enabled = Boolean(action);
	useEffect(() => {
		if (!enabled) return;
		function signIn(event: Event) {
			if (!current.current || event.defaultPrevented) return;
			event.preventDefault();
			current.current();
		}
		window.addEventListener(TOOL_DRAFT_SIGN_IN, signIn);
		return () => window.removeEventListener(TOOL_DRAFT_SIGN_IN, signIn);
	}, [enabled]);
}
