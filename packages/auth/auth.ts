import { passkey } from "@better-auth/passkey";
import {
	ensureOneTimeLoginCreditGrant,
	getInvitationById,
	getOrganizationMembership,
	getPurchasesByOrganizationId,
	getPurchasesByUserId,
	getUserByEmail,
	getUserById,
	setUserRegistrationAttributionOnce,
	recordGrowthEvent,
} from "@repo/database/auth";
import { db } from "@repo/database/client";
import { config as i18nConfig, type Locale } from "@repo/i18n/config";
import { logger } from "@repo/logs";
import { canReceiveNewFreeAllowance } from "@repo/utils/free-eligibility";
import { ATTRIBUTION_COOKIE_NAME } from "@repo/utils/lib/acquisition-attribution";
import { getBaseUrl } from "@repo/utils/lib/base-url";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { betterAuth } from "better-auth/minimal";
import {
	admin,
	anonymous,
	magicLink,
	oneTap,
	openAPI,
	organization,
	twoFactor,
} from "better-auth/plugins";
import { parseCookie as parseCookies } from "cookie";

import { config } from "./config";
import {
	getAnonymousBootstrapEmail,
	isAnonymousBootstrap,
	runRegisteredUserCreatedLifecycle,
} from "./lib/anonymous-boundary";
import { finalSessionJourneyPlugin } from "./lib/final-session-journey";
import { inviteCookieToClear } from "./lib/invite-intent";
import { inviteRewardsPlugin, registerInvitedUser } from "./lib/invite-rewards";
import { updateSeatsInOrganizationSubscription } from "./lib/organization";
import { cancelOrganizationSubscriptionsBeforeDeletion } from "./lib/organization-deletion";
import { validateOrganizationSlugBeforeCreate } from "./lib/organization-slug";
import {
	persistNewUserRegistrationAttribution,
	shouldClearRegistrationAttributionCookie,
} from "./lib/registration-attribution";
import { persistRegistrationConversion } from "./lib/registration-conversion";
import { sessionAdapter } from "./lib/session-adapter";
import { invitationOnlyPlugin } from "./plugins/invitation-only";

const getLocaleFromRequest = (request?: Request) => {
	const cookies = parseCookies(request?.headers.get("cookie") ?? "");
	return (cookies[i18nConfig.localeCookieName] as Locale) ?? i18nConfig.defaultLocale;
};

const appUrl = getBaseUrl(process.env.NEXT_PUBLIC_SAAS_URL, 3000);

// Prisma owns the database and migrations. Session reads keep the full plugin
// chain but do not initialize a second database engine, mail or payment SDKs.
export const auth = betterAuth({
	baseURL: appUrl,
	trustedOrigins: [appUrl],
	database: sessionAdapter,
	advanced: {
		database: {
			generateId: false,
		},
	},
	session: {
		expiresIn: config.sessionCookieMaxAge,
		freshAge: 0,
	},
	databaseHooks: {
		session: {
			create: {
				before: async (session) => {
					// A newly created anonymous principal has no active organization.
					if (isAnonymousBootstrap()) return { data: { ...session, activeOrganizationId: null } };
					const user = await getUserById(session.userId);
					return {
						data: {
							...session,
							activeOrganizationId: user?.lastActiveOrganizationId ?? null,
						},
					};
				},
				after: async (session) => {
					if (isAnonymousBootstrap() || !canReceiveNewFreeAllowance()) return;
					try {
						await ensureOneTimeLoginCreditGrant({ ownerId: session.userId }, db);
					} catch (error) {
						// Balance reads and generation admission retry this idempotent gift.
						logger.error("Login credit bonus could not be granted", {
							ctx: "loginCreditBonus",
							userId: session.userId,
							errorType: error instanceof Error ? error.name : "UnknownError",
						});
					}
				},
			},
		},
		user: {
			create: {
				after: async (createdUser, ctx) => {
					if (!createdUser?.id) {
						return;
					}
					await registerInvitedUser(createdUser, ctx);
					try {
						await persistNewUserRegistrationAttribution(createdUser, ctx, {
							origin: appUrl,
							save: setUserRegistrationAttributionOnce,
						});
					} catch (error) {
						// Attribution is optional analytics and must not prevent account creation.
						logger.error("Registration attribution could not be saved", {
							ctx: "registrationAttribution",
							userId: createdUser.id,
							errorType: error instanceof Error ? error.name : "UnknownError",
						});
					}
					try {
						await persistRegistrationConversion(createdUser, ctx, {
							origin: appUrl,
							save: recordGrowthEvent,
						});
					} catch (error) {
						logger.error("Registration conversion observation could not be saved", {
							ctx: "registrationConversion",
							errorType: error instanceof Error ? error.name : "UnknownError",
						});
					}
					await runRegisteredUserCreatedLifecycle(createdUser, async (userId) => {
						try {
							const { createWelcomeNotification } = await import("@repo/notifications");
							await createWelcomeNotification(userId);
						} catch (error) {
							logger.error(error, {
								ctx: "createWelcomeNotification",
								userId,
							});
						}
					});
				},
			},
		},
	},
	account: {
		accountLinking: {
			enabled: true,
			trustedProviders: ["google", "github"],
		},
	},
	hooks: {
		after: createAuthMiddleware(async (ctx) => {
			if (shouldClearRegistrationAttributionCookie(ctx)) {
				const invite = inviteCookieToClear(ctx.request?.headers ?? ctx.headers);
				if (invite) ctx.setCookie(invite.name, "", invite.options);
				ctx.setCookie(ATTRIBUTION_COOKIE_NAME, "", {
					path: "/",
					maxAge: 0,
					sameSite: "lax",
					secure: new URL(appUrl).protocol === "https:",
				});
			}
			if (ctx.path.startsWith("/organization/accept-invitation")) {
				const { invitationId } = ctx.body;

				if (!invitationId) {
					return;
				}

				const invitation = await getInvitationById(invitationId);

				if (!invitation) {
					return;
				}

				await updateSeatsInOrganizationSubscription(invitation.organizationId);
			} else if (ctx.path.startsWith("/organization/remove-member")) {
				const { organizationId } = ctx.body;

				if (!organizationId) {
					return;
				}

				await updateSeatsInOrganizationSubscription(organizationId);
			}
		}),
		before: createAuthMiddleware(async (ctx) => {
			if (ctx.path === "/one-tap/callback" && !config.enableGoogleOneTap) {
				throw new APIError("NOT_FOUND", { message: "Google One Tap is disabled" });
			}
			if (ctx.path.startsWith("/delete-user")) {
				const userId = ctx.context.session?.session.userId;

				if (userId) {
					const purchases = await getPurchasesByUserId(userId);
					const subscriptions = purchases.filter(
						(purchase) => purchase.type === "SUBSCRIPTION" && purchase.subscriptionId !== null,
					);

					if (subscriptions.length > 0) {
						const { cancelProviderSubscription } = await import("@repo/payments");
						for (const subscription of subscriptions) {
							await cancelProviderSubscription(
								subscription.provider,
								// oxlint-disable-next-line typescript/no-non-null-assertion -- This is a valid case
								subscription.subscriptionId!,
							);
						}
					}
				}
			}
		}),
	},
	user: {
		additionalFields: {
			onboardingComplete: {
				type: "boolean",
				required: false,
			},
			locale: {
				type: "string",
				required: false,
			},
			lastActiveOrganizationId: {
				type: "string",
				required: false,
			},
		},
		deleteUser: {
			enabled: true,
		},
		changeEmail: {
			enabled: true,
			sendChangeEmailConfirmation: async ({ user: { email, name }, url }, request) => {
				const locale = getLocaleFromRequest(request);
				const { sendEmail } = await import("@repo/mail");
				await sendEmail({
					to: email,
					templateId: "emailVerification",
					context: {
						url,
						name,
					},
					locale,
				});
			},
		},
	},
	emailAndPassword: {
		enabled: true,
		// If signup is disabled, the only way to sign up is via an invitation. So in this case we can auto sign in the user, as the email is already verified by the invitation.
		// If signup is enabled, we can't auto sign in the user, as the email is not verified yet.
		autoSignIn: !config.enableSignup,
		requireEmailVerification: config.enableSignup,
		sendResetPassword: async ({ user, url }, request) => {
			const locale = getLocaleFromRequest(request);
			const { sendEmail } = await import("@repo/mail");
			await sendEmail({
				to: user.email,
				templateId: "forgotPassword",
				context: {
					url,
					name: user.name,
				},
				locale,
			});
		},
		minPasswordLength: 8,
	},
	emailVerification: {
		sendOnSignUp: config.enableSignup,
		autoSignInAfterVerification: true,
		sendVerificationEmail: async ({ user: { email, name }, url }, request) => {
			const locale = getLocaleFromRequest(request);
			const { sendEmail } = await import("@repo/mail");
			await sendEmail({
				to: email,
				templateId: "emailVerification",
				context: {
					url,
					name,
				},
				locale,
			});
		},
	},
	socialProviders: {
		google: {
			clientId: process.env.GOOGLE_CLIENT_ID as string,
			clientSecret: process.env.GOOGLE_CLIENT_SECRET as string,
			scope: ["email", "profile"],
		},
		github: {
			clientId: process.env.GITHUB_CLIENT_ID as string,
			clientSecret: process.env.GITHUB_CLIENT_SECRET as string,
			scope: ["user:email"],
		},
	},
	plugins: [
		admin(),
		anonymous({
			disableDeleteAnonymousUser: true,
			generateRandomEmail: getAnonymousBootstrapEmail,
		}),
		passkey(),
		oneTap({ disableSignup: !config.enableSignup }),
		magicLink({
			disableSignUp: false,
			sendMagicLink: async ({ email, url }, ctx) => {
				const request = ctx?.request as Request;

				const locale = getLocaleFromRequest(request);
				const { sendEmail } = await import("@repo/mail");
				await sendEmail({
					to: email,
					templateId: "magicLink",
					context: {
						url,
					},
					locale,
				});
			},
		}),
		organization({
			organizationHooks: {
				beforeCreateOrganization: validateOrganizationSlugBeforeCreate,
				beforeUpdateOrganization: validateOrganizationSlugBeforeCreate,
				beforeDeleteOrganization: async ({ organization, user }) => {
					const { cancelProviderSubscription } = await import("@repo/payments");
					await cancelOrganizationSubscriptionsBeforeDeletion(
						{
							organizationId: organization.id,
							userId: user.id,
						},
						{
							findMembership: getOrganizationMembership,
							listPurchases: getPurchasesByOrganizationId,
							cancelSubscription: cancelProviderSubscription,
						},
					);
				},
			},
			sendInvitationEmail: async ({ email, id, organization }, request) => {
				const locale = getLocaleFromRequest(request);
				const existingUser = await getUserByEmail(email);

				const url = new URL(
					existingUser ? "/login" : "/signup",
					getBaseUrl(process.env.NEXT_PUBLIC_SAAS_URL, 3000),
				);

				url.searchParams.set("invitationId", id);
				url.searchParams.set("email", email);

				const { sendEmail } = await import("@repo/mail");
				await sendEmail({
					to: email,
					templateId: "organizationInvitation",
					locale,
					context: {
						organizationName: organization.name,
						url: url.toString(),
					},
				});
			},
		}),
		openAPI(),
		invitationOnlyPlugin(),
		twoFactor(),
		inviteRewardsPlugin(),
		finalSessionJourneyPlugin(),
	],
	onAPIError: {
		onError(error, ctx) {
			logger.error(error, { ctx });
		},
	},
});

export * from "./lib/organization";

export type Session = typeof auth.$Infer.Session;

export type ActiveOrganization = NonNullable<
	Awaited<ReturnType<typeof auth.api.getFullOrganization>>
>;

export type Organization = typeof auth.$Infer.Organization;

export type OrganizationMemberRole = ActiveOrganization["members"][number]["role"];

export type OrganizationInvitationStatus = typeof auth.$Infer.Invitation.status;

export type OrganizationMetadata = Record<string, unknown> | undefined;
