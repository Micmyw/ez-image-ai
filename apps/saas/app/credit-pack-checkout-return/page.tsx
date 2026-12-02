import { CreditPackCheckoutReturnContent } from "@payments/components/CreditPackCheckoutReturnContent";
import { getCheckoutReturnParams } from "@payments/lib/checkout-return-session";
import { AuthWrapper } from "@shared/components/AuthWrapper";
import { RegisteredWorkspaceBoundary } from "@shared/components/RegisteredWorkspaceBoundary";
import { getTranslations } from "next-intl/server";
import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function generateMetadata() {
	const t = await getTranslations("creditPackCheckoutReturn");

	return { title: t("title"), robots: { index: false, follow: false } };
}

export default async function CreditPackCheckoutReturnPage({
	searchParams,
}: {
	searchParams: Promise<{
		intentId?: string | string[];
		token?: string | string[];
		approved?: string | string[];
		canceled?: string | string[];
		resume?: string | string[];
	}>;
}) {
	const [params, t] = await Promise.all([
		searchParams.then((query) => getCheckoutReturnParams("/credit-pack-checkout-return", query)),
		getTranslations("creditPackCheckoutReturn"),
	]);

	const intentId = typeof params.intentId === "string" ? params.intentId.trim() : undefined;
	if (!intentId || intentId.length > 128) redirect("/pricing");
	const canceled = params.canceled !== undefined;
	const providerOrderId =
		!canceled && typeof params.token === "string" ? params.token.trim() || undefined : undefined;

	return (
		<RegisteredWorkspaceBoundary>
			<AuthWrapper>
				<div className="mb-4 text-center">
					<h1 className="font-bold text-2xl lg:text-3xl">{t("title")}</h1>
					<p className="text-sm lg:text-base text-muted-foreground">{t("description")}</p>
				</div>
				<CreditPackCheckoutReturnContent
					intentId={intentId}
					providerOrderId={providerOrderId}
					canceled={canceled}
					approved={!canceled && params.approved === "1"}
				/>
			</AuthWrapper>
		</RegisteredWorkspaceBoundary>
	);
}
