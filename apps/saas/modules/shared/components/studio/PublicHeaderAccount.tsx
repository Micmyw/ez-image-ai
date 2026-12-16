"use client";

import { useSessionQuery } from "@auth/lib/api";
import { SessionContext } from "@auth/lib/session-context";
import { useTranslations } from "next-intl";
import dynamic from "next/dynamic";
import { Fragment, useContext } from "react";

import { DeferredHeaderNavigationMenu as HeaderNavigationMenu } from "./DeferredHeaderNavigationMenu";
import { HeaderPurchaseActions } from "./HeaderPurchaseActions";

import "./studio.css";

const UserMenu = dynamic(() => import("../UserMenu").then((module) => module.UserMenu));
const NotificationCenter = dynamic(() =>
	import("../NotificationCenter").then((module) => module.NotificationCenter),
);
const SessionProvider = dynamic(() =>
	import("@auth/components/SessionProvider").then((module) => module.SessionProvider),
);

export function PublicHeaderAccount() {
	const { data: session } = useSessionQuery();
	const Account = useContext(SessionContext) ? Fragment : SessionProvider;
	const t = useTranslations("common.menu");
	const registered = Boolean(session?.user && session.user.isAnonymous !== true);
	return (
		<div className="studio-header-account">
			<HeaderPurchaseActions registered={registered} />
			{registered ? (
				<Account>
					<div className="studio-header-user-controls">
						<UserMenu studio />
					</div>
					<HeaderNavigationMenu
						registered
						admin={session?.user.role === "admin"}
						account={
							<>
								<UserMenu showUserName studio />
								<NotificationCenter />
							</>
						}
					/>
				</Account>
			) : (
				<>
					{/* Account routes read the saved locale in a fresh root layout. */}
					<a className="text-sm text-violet-200 whitespace-nowrap" href="/login">
						{t("login")}
					</a>
					<HeaderNavigationMenu registered={false} />
				</>
			)}
		</div>
	);
}
