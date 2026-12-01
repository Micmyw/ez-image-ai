"use client";

import { ProgressProvider } from "@bprogress/next/app";
import { UpgradeProvider } from "@payments/components/UpgradeProvider";
import { Suspense, type PropsWithChildren } from "react";

import { ConversionTracking } from "./ConversionTracking";
import { PurchaseAttribution } from "./PurchaseAttribution";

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
			<Suspense fallback={null}>
				<ConversionTracking />
			</Suspense>
			<AggregateTrafficTracking />
			<UpgradeProvider>{children}</UpgradeProvider>
		</ProgressProvider>
	);
}
import { AggregateTrafficTracking } from "./AggregateTrafficTracking";
