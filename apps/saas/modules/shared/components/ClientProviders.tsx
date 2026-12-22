"use client";

import { useSessionQuery } from "@auth/lib/api";
import { ProgressProvider } from "@bprogress/next/app";
import { CreditRewardsProvider } from "@payments/components/CreditRewardsProvider";
import { UpgradeProvider } from "@payments/components/UpgradeProvider";
import dynamic from "next/dynamic";
import { Suspense, type PropsWithChildren, useEffect, useState } from "react";

import { AggregateTrafficTracking } from "./AggregateTrafficTracking";
import { ConversionTracking } from "./ConversionTracking";
import { PurchaseAttribution } from "./PurchaseAttribution";

// Toasts are emitted by account, organization and administrator controls only.
const Toaster = dynamic(() => import("@repo/ui/components/toast").then((module) => module.Toaster));

function AccountToaster() {
	const user = useSessionQuery().data?.user;
	// Account deletion clears the session before displaying its success message.
	const [enabled, setEnabled] = useState(false);
	useEffect(() => {
		if (user && !user.isAnonymous) setEnabled(true);
	}, [user]);
	return enabled ? <Toaster position="top-right" /> : null;
}

export function ClientProviders({ children }: PropsWithChildren) {
	return (
		<ProgressProvider
			height="4px"
			color="var(--color-primary)"
			options={{ showSpinner: false }}
			shallowRouting
			delay={250}
		>
			<PurchaseAttribution />
			<UpgradeProvider>
				<CreditRewardsProvider>{children}</CreditRewardsProvider>
			</UpgradeProvider>
			<SessionTracking />
		</ProgressProvider>
	);
}

// A session observer created while the server is still streaming an account
// page can mask its authorized snapshot with an empty query. Analytics has no
// markup and can subscribe after the first client commit.
function SessionTracking() {
	const [mounted, setMounted] = useState(false);
	useEffect(() => setMounted(true), []);
	return (
		mounted && (
			<>
				<Suspense fallback={null}>
					<ConversionTracking />
				</Suspense>
				<AggregateTrafficTracking />
				<AccountToaster />
			</>
		)
	);
}
