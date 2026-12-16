"use client";

import { createContext, useState, type ReactNode } from "react";

interface Preview {
	ownerId: string;
	assetId: string;
	url: string;
}

// Borrow the panel's object URL only within this editor. The panel owns
// revocation. Nothing enters the shared query cache or persisted draft.
export const LocalReferencePreview = createContext<
	readonly [Preview | null, (value: Preview | null) => void]
>([null, () => {}]);

export function LocalReferenceProvider({ children }: { children: ReactNode }) {
	const preview = useState<Preview | null>(null);
	return <LocalReferencePreview value={preview}>{children}</LocalReferencePreview>;
}
