"use client";

import { focusManager } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

// Share React Query's visibility listener across the editor, lists and previews.
const subscribe = (notify: () => void) => focusManager.subscribe(notify);
const visible = () => focusManager.isFocused();
const serverSnapshot = () => true;

export function usePageVisible() {
	return useSyncExternalStore(subscribe, visible, serverSnapshot);
}
