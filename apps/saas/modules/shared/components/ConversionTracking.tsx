"use client";

import { useSessionQuery } from "@auth/lib/api";
import { publicAnalyticsPath } from "@repo/utils/lib/analytics-page";
import { captureConversionEntry } from "@repo/utils/lib/conversion-entry";
import {
	invalidatePendingBrowserGrowthAnalytics,
	trackBrowserGrowthEvent,
} from "@repo/utils/lib/growth-analytics-browser";
import { PVUV_ORIGIN } from "@repo/utils/lib/pvuv";
import { useCookieConsent } from "@shared/hooks/cookie-consent";
import { orpc } from "@shared/lib/orpc-query-utils";
import { updatePvuvBrowser } from "@shared/lib/pvuv-browser";
import { useMutation } from "@tanstack/react-query";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useRef } from "react";

export function ConversionTracking() {
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const { analyticsAllowed, consentStatus, policyReady } = useCookieConsent();
	const session = useSessionQuery();
	const user = session.data?.user;
	const lastPage = useRef<string | null>(null);
	const lastUser = useRef<string | null | undefined>(undefined);
	const memberId = user && !user.isAnonymous ? user.id : undefined;
	const internal = user?.role === "admin" || !!session.data?.session.impersonatedBy;
	const pvuvAllowed = analyticsAllowed && session.isSuccess && !internal;
	const { mutate: syncPermission } = useMutation(
		orpc.analytics.syncPvuvConsent.mutationOptions({
			scope: { id: "pvuv-consent" },
			retry: 1,
		}),
	);
	useEffect(() => {
		updatePvuvBrowser(window, pvuvAllowed, memberId);
	}, [pvuvAllowed, memberId, pathname, searchParams]);
	useEffect(() => {
		if (window.location.origin === PVUV_ORIGIN && memberId && !internal && policyReady)
			syncPermission({ allowed: analyticsAllowed, expectedUserId: memberId });
	}, [analyticsAllowed, consentStatus, internal, memberId, policyReady, syncPermission]);
	useEffect(() => {
		captureConversionEntry();
	}, []);
	useEffect(() => {
		if (!analyticsAllowed || user?.role === "admin") {
			lastPage.current = null;
			return;
		}
		const path = publicAnalyticsPath(new URL(window.location.href));
		if (path && lastPage.current !== path) {
			lastPage.current = path;
			void trackBrowserGrowthEvent({ name: "page_viewed" });
		} else if (!path) lastPage.current = null;
	}, [pathname, analyticsAllowed, user?.role]);
	useEffect(() => {
		if (!session.isSuccess) return;
		const current = analyticsAllowed && memberId ? memberId : null;
		if (lastUser.current === current) return;
		if (lastUser.current !== undefined) invalidatePendingBrowserGrowthAnalytics();
		lastUser.current = current;
		if (!current) return;
		// The API resolves identity from the session; no browser-supplied user ID is accepted.
		void trackBrowserGrowthEvent({ name: "identity_observed" });
	}, [session.isSuccess, memberId, analyticsAllowed]);
	return null;
}
