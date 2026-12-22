import { createId as cuid } from "@paralleldrive/cuid2";
import { relations, sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	index,
	primaryKey,
	integer,
	jsonb,
	pgEnum,
	pgTable,
	text,
	timestamp,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const purchaseTypeEnum = pgEnum("PurchaseType", ["SUBSCRIPTION", "ONE_TIME"]);

export const paymentProductKindEnum = pgEnum("PaymentProductKind", [
	"PLAN",
	"CREDIT_PACK",
	"IMAGE_PASS",
]);

export const ownerTypeEnum = pgEnum("OwnerType", ["USER", "ORGANIZATION"]);

export const creditAccount = pgTable(
	"credit_account",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => cuid()),
		ownerType: ownerTypeEnum("ownerType").notNull(),
		ownerId: text("ownerId").notNull(),
		spendableCredits: bigint("spendableCredits", { mode: "bigint" }).notNull().default(0n),
		reservedCredits: bigint("reservedCredits", { mode: "bigint" }).notNull().default(0n),
		creditDebt: bigint("creditDebt", { mode: "bigint" }).notNull().default(0n),
		freeGenerationCount: integer("freeGenerationCount").notNull().default(0),
		outputModerationGraceJobId: text("outputModerationGraceJobId"),
		version: integer("version").notNull().default(0),
		createdAt: timestamp("createdAt", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
		updatedAt: timestamp("updatedAt", { withTimezone: true, precision: 3 })
			.notNull()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		uniqueIndex("credit_account_ownerType_ownerId_key").on(table.ownerType, table.ownerId),
	],
);

export const portraitPackTrial = pgTable(
	"portrait_pack_trial",
	{
		subjectKey: text("subjectKey").notNull(),
		slot: integer("slot").notNull(),
		requestId: text("requestId").notNull(),
		cardKeys: jsonb("cardKeys").$type<string[]>().notNull(),
		createdAt: timestamp("createdAt", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
	},
	(table) => [
		primaryKey({ columns: [table.subjectKey, table.slot] }),
		check("portrait_pack_trial_slot_range", sql`${table.slot} BETWEEN 1 AND 2`),
		uniqueIndex("portrait_pack_trial_subjectKey_requestId_key").on(
			table.subjectKey,
			table.requestId,
		),
	],
);

export const guestTrialEntitlement = pgTable(
	"guest_trial_entitlement",
	{
		subjectKey: text("subjectKey").primaryKey(),
		trialId: text("trialId").notNull(),
		reservedJobId: text("reservedJobId"),
		createdAt: timestamp("createdAt", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
	},
	(table) => [index("guest_trial_entitlement_trialId_idx").on(table.trialId)],
);

export const mediaOwnerStorageFence = pgTable(
	"media_owner_storage_fence",
	{
		ownerType: ownerTypeEnum("ownerType").notNull(),
		ownerId: text("ownerId").notNull(),
		revision: bigint("revision", { mode: "bigint" }).notNull().default(0n),
	},
	(table) => [primaryKey({ columns: [table.ownerType, table.ownerId] })],
);

export const mediaWorkflowPhaseOwner = pgTable(
	"media_workflow_phase_owner",
	{
		phaseKey: text("phaseKey")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		phaseKind: text("phaseKind").notNull(),
		subjectId: text("subjectId").notNull(),
		generation: integer("generation").notNull(),
		workflowId: text("workflowId").notNull(),
		epoch: integer("epoch").notNull().default(1),
		leasedUntil: timestamp("leasedUntil", { withTimezone: true, precision: 3 }).notNull(),
		createdAt: timestamp("createdAt", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
		updatedAt: timestamp("updatedAt", { withTimezone: true, precision: 3 })
			.notNull()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		uniqueIndex("media_workflow_phase_owner_phaseKind_subjectId_generation_key").on(
			table.phaseKind,
			table.subjectId,
			table.generation,
		),
		index("media_workflow_phase_owner_leasedUntil_idx").on(table.leasedUntil),
	],
);

export const subscriptionStatusEnum = pgEnum("SubscriptionStatus", [
	"PENDING",
	"ACTIVE",
	"PAST_DUE",
	"CANCELED",
	"EXPIRED",
]);

export const paymentCheckoutIntentStatusEnum = pgEnum("PaymentCheckoutIntentStatus", [
	"CREATED",
	"PROVIDER_CREATING",
	"PROVIDER_PENDING",
	"COMPLETED",
	"EXPIRED",
	"CANCELED",
	"REVIEW",
]);

export const creditPackFulfillmentStatusEnum = pgEnum("CreditPackFulfillmentStatus", [
	"FULFILLED",
	"PARTIALLY_REFUNDED",
	"REFUNDED",
]);

export const creditPackAdjustmentStatusEnum = pgEnum("CreditPackAdjustmentStatus", [
	"PENDING",
	"REQUIRES_ACTION",
	"SUCCEEDED",
	"FAILED",
	"CANCELED",
]);

export const notificationTypeEnum = pgEnum("NotificationType", [
	"WELCOME",
	"APP_UPDATE",
	"MODERATION_ALERT",
]);

export const notificationTargetEnum = pgEnum("NotificationTarget", ["IN_APP", "EMAIL"]);

export const user = pgTable("user", {
	id: text("id")
		.$defaultFn(() => cuid())
		.primaryKey(),
	name: text("name").notNull(),
	email: text("email").notNull().unique(),
	emailVerified: boolean("emailVerified").default(false).notNull(),
	image: text("image"),
	createdAt: timestamp("createdAt").defaultNow().notNull(),
	updatedAt: timestamp("updatedAt")
		.defaultNow()
		.$onUpdate(() => /* @__PURE__ */ new Date())
		.notNull(),
	role: text("role"),
	banned: boolean("banned").default(false),
	banReason: text("banReason"),
	banExpires: timestamp("banExpires"),
	twoFactorEnabled: boolean("twoFactorEnabled").default(false),
	onboardingComplete: boolean("onboardingComplete"),
	paymentsCustomerId: text("paymentsCustomerId"),
	locale: text("locale"),
	lastActiveOrganizationId: text("lastActiveOrganizationId"),
	isAnonymous: boolean("isAnonymous").default(false).notNull(),
	registrationAttribution: jsonb("registrationAttribution"),
	pvuvAnalyticsUntil: timestamp("pvuvAnalyticsUntil", { withTimezone: true, precision: 3 }),
});

export const inviteRewardLink = pgTable("invite_reward_link", {
	ownerId: text("ownerId")
		.primaryKey()
		.references(() => user.id, { onDelete: "cascade", onUpdate: "cascade" }),
	code: text("code").notNull().unique(),
	firstBrowserHash: text("firstBrowserHash").notNull(),
	previousBrowserHash: text("previousBrowserHash"),
	latestBrowserHash: text("latestBrowserHash"),
	createdAt: timestamp("createdAt", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
});

export const inviteRewardRegistration = pgTable(
	"invite_reward_registration",
	{
		inviteeId: text("inviteeId").primaryKey(),
		inviterId: text("inviterId").notNull(),
		browserHash: text("browserHash").notNull().unique(),
		rewardSlot: integer("rewardSlot"),
		createdAt: timestamp("createdAt", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
	},
	(table) => [
		check(
			"invite_reward_registration_distinct_users",
			sql`${table.inviterId} <> ${table.inviteeId}`,
		),
		check("invite_reward_registration_slot_range", sql`${table.rewardSlot} BETWEEN 1 AND 5`),
		uniqueIndex("invite_reward_registration_inviterId_rewardSlot_key").on(
			table.inviterId,
			table.rewardSlot,
		),
	],
);

export const session = pgTable(
	"session",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		expiresAt: timestamp("expiresAt").notNull(),
		token: text("token").notNull().unique(),
		createdAt: timestamp("createdAt").defaultNow().notNull(),
		updatedAt: timestamp("updatedAt")
			.$onUpdate(() => /* @__PURE__ */ new Date())
			.notNull(),
		ipAddress: text("ipAddress"),
		userAgent: text("userAgent"),
		userId: text("userId")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		impersonatedBy: text("impersonatedBy"),
		activeOrganizationId: text("activeOrganizationId"),
	},
	(table) => [index("session_userId_idx").on(table.userId)],
);

export const account = pgTable(
	"account",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		accountId: text("accountId").notNull(),
		providerId: text("providerId").notNull(),
		userId: text("userId")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		accessToken: text("accessToken"),
		refreshToken: text("refreshToken"),
		idToken: text("idToken"),
		accessTokenExpiresAt: timestamp("accessTokenExpiresAt"),
		refreshTokenExpiresAt: timestamp("refreshTokenExpiresAt"),
		scope: text("scope"),
		password: text("password"),
		createdAt: timestamp("createdAt").defaultNow().notNull(),
		updatedAt: timestamp("updatedAt")
			.$onUpdate(() => /* @__PURE__ */ new Date())
			.notNull(),
	},
	(table) => [index("account_userId_idx").on(table.userId)],
);

export const verification = pgTable(
	"verification",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		identifier: text("identifier").notNull(),
		value: text("value").notNull(),
		expiresAt: timestamp("expiresAt").notNull(),
		createdAt: timestamp("createdAt").defaultNow().notNull(),
		updatedAt: timestamp("updatedAt")
			.defaultNow()
			.$onUpdate(() => /* @__PURE__ */ new Date())
			.notNull(),
	},
	(table) => [index("verification_identifier_idx").on(table.identifier)],
);

export const passkey = pgTable(
	"passkey",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		name: text("name"),
		publicKey: text("publicKey").notNull(),
		userId: text("userId")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		credentialID: text("credentialID").notNull(),
		counter: integer("counter").notNull(),
		deviceType: text("deviceType").notNull(),
		backedUp: boolean("backedUp").notNull(),
		transports: text("transports"),
		createdAt: timestamp("createdAt"),
		aaguid: text("aaguid"),
	},
	(table) => [
		index("passkey_userId_idx").on(table.userId),
		index("passkey_credentialID_idx").on(table.credentialID),
	],
);

export const organization = pgTable(
	"organization",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		name: text("name").notNull(),
		slug: text("slug").notNull().unique(),
		logo: text("logo"),
		createdAt: timestamp("createdAt").notNull(),
		metadata: text("metadata"),
		paymentsCustomerId: text("paymentsCustomerId"),
	},
	(table) => [uniqueIndex("organization_slug_uidx").on(table.slug)],
);

export const member = pgTable(
	"member",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		organizationId: text("organizationId")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		userId: text("userId")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		role: text("role").default("member").notNull(),
		createdAt: timestamp("createdAt").notNull(),
	},
	(table) => [
		index("member_organizationId_idx").on(table.organizationId),
		index("member_userId_idx").on(table.userId),
	],
);

export const invitation = pgTable(
	"invitation",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		organizationId: text("organizationId")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		email: text("email").notNull(),
		role: text("role"),
		status: text("status").default("pending").notNull(),
		expiresAt: timestamp("expiresAt").notNull(),
		createdAt: timestamp("createdAt").defaultNow().notNull(),
		inviterId: text("inviterId")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
	},
	(table) => [
		index("invitation_organizationId_idx").on(table.organizationId),
		index("invitation_email_idx").on(table.email),
	],
);

export const twoFactor = pgTable(
	"twoFactor",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		secret: text("secret").notNull(),
		backupCodes: text("backupCodes").notNull(),
		verified: boolean("verified").default(false).notNull(),
		userId: text("userId")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		failedVerificationCount: integer("failedVerificationCount").default(0),
		lockedUntil: timestamp("lockedUntil"),
	},
	(table) => [
		index("twoFactor_secret_idx").on(table.secret),
		index("twoFactor_userId_idx").on(table.userId),
	],
);

export const purchase = pgTable(
	"purchase",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		organizationId: text("organizationId").references(() => organization.id, {
			onDelete: "cascade",
		}),
		userId: text("userId").references(() => user.id, {
			onDelete: "cascade",
		}),
		type: purchaseTypeEnum("type").notNull(),
		productKind: paymentProductKindEnum("productKind").default("PLAN").notNull(),
		provider: text("provider").default("stripe").notNull(),
		customerId: text("customerId").notNull(),
		subscriptionId: text("subscriptionId"),
		priceId: text("priceId").notNull(),
		status: text("status"),
		attribution: jsonb("attribution"),
		createdAt: timestamp("createdAt").defaultNow().notNull(),
		updatedAt: timestamp("updatedAt"),
	},
	(table) => [
		uniqueIndex("purchase_provider_subscriptionId_uidx").on(table.provider, table.subscriptionId),
		index("purchase_subscriptionId_idx").on(table.subscriptionId),
		index("purchase_userId_idx").on(table.userId),
		check(
			"purchase_exactly_one_owner",
			sql`num_nonnulls(${table.organizationId}, ${table.userId}) = 1`,
		),
		check(
			"purchase_credit_pack_shape",
			sql`${table.productKind} = 'PLAN' OR (${table.provider} IN ('paypal', 'waffo') AND ${table.type} = 'ONE_TIME' AND ${table.subscriptionId} IS NULL)`,
		),
	],
);

export const billingPlan = pgTable(
	"billing_plan",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		provider: text("provider").notNull(),
		providerPriceId: text("providerPriceId").notNull(),
		productKind: paymentProductKindEnum("productKind").default("PLAN").notNull(),
		name: text("name").notNull(),
		creditsPerPeriod: bigint("creditsPerPeriod", { mode: "bigint" }).notNull(),
		priceMicros: bigint("priceMicros", { mode: "bigint" }).notNull(),
		currency: text("currency").notNull(),
		active: boolean("active").default(true).notNull(),
		version: integer("version").default(1).notNull(),
		metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull(),
		createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
		updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
	},
	(table) => [
		uniqueIndex("billing_plan_provider_providerPriceId_uidx").on(
			table.provider,
			table.providerPriceId,
		),
		check(
			"billing_plan_credit_pack_provider",
			sql`${table.productKind} = 'PLAN' OR ${table.provider} IN ('paypal', 'waffo')`,
		),
	],
);

export const subscription = pgTable(
	"subscription",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		ownerType: ownerTypeEnum("ownerType").notNull(),
		ownerId: text("ownerId").notNull(),
		provider: text("provider").notNull(),
		providerSubscriptionId: text("providerSubscriptionId").notNull(),
		planId: text("planId")
			.notNull()
			.references(() => billingPlan.id, { onDelete: "restrict" }),
		purchaseId: text("purchaseId").references(() => purchase.id, { onDelete: "set null" }),
		status: subscriptionStatusEnum("status").notNull(),
		currentPeriodStart: timestamp("currentPeriodStart", { withTimezone: true }),
		currentPeriodEnd: timestamp("currentPeriodEnd", { withTimezone: true }),
		cancelAtPeriodEnd: boolean("cancelAtPeriodEnd").default(false).notNull(),
		cancellationRequestedAt: timestamp("cancellationRequestedAt", { withTimezone: true }),
		renewalDisabledAt: timestamp("renewalDisabledAt", { withTimezone: true }),
		cancellationError: text("cancellationError"),
		scheduledPlanId: text("scheduledPlanId"),
		lastProviderEventAt: timestamp("lastProviderEventAt", { withTimezone: true }),
		lastProviderEventId: text("lastProviderEventId"),
		lastReconciliationSweepId: text("lastReconciliationSweepId"),
		lastReconciliationAppliedSweepId: text("lastReconciliationAppliedSweepId"),
		lastReconciledAt: timestamp("lastReconciledAt", { withTimezone: true }),
		graceEndsAt: timestamp("graceEndsAt", { withTimezone: true }),
		refundTerminationRequestedAt: timestamp("refundTerminationRequestedAt", { withTimezone: true }),
		refundTerminationPaymentId: text("refundTerminationPaymentId"),
		refundTerminationEnvironment: text("refundTerminationEnvironment"),
		refundTerminatedAt: timestamp("refundTerminatedAt", { withTimezone: true }),
		refundTerminationError: text("refundTerminationError"),
		createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
		updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
	},
	(table) => [
		uniqueIndex("subscription_provider_providerSubscriptionId_uidx").on(
			table.provider,
			table.providerSubscriptionId,
		),
		uniqueIndex("subscription_purchaseId_uidx").on(table.purchaseId),
		index("subscription_owner_status_idx").on(table.ownerType, table.ownerId, table.status),
		index("subscription_planId_idx").on(table.planId),
		index("subscription_provider_status_createdAt_idx").on(
			table.provider,
			table.status,
			table.createdAt,
		),
	],
);

export const paymentCustomer = pgTable(
	"payment_customer",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		provider: text("provider").notNull(),
		ownerType: ownerTypeEnum("ownerType").notNull(),
		ownerId: text("ownerId").notNull(),
		providerCustomerId: text("providerCustomerId").notNull(),
		createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
		updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
	},
	(table) => [
		uniqueIndex("payment_customer_provider_owner_uidx").on(
			table.provider,
			table.ownerType,
			table.ownerId,
		),
		index("payment_customer_provider_customer_idx").on(table.provider, table.providerCustomerId),
	],
);

export const paymentCheckoutIntent = pgTable(
	"payment_checkout_intent",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		provider: text("provider").notNull(),
		ownerType: ownerTypeEnum("ownerType").notNull(),
		ownerId: text("ownerId").notNull(),
		submittedByUserId: text("submittedByUserId").notNull(),
		productKind: paymentProductKindEnum("productKind").default("PLAN").notNull(),
		billingPlanId: text("billingPlanId")
			.notNull()
			.references(() => billingPlan.id, { onDelete: "restrict" }),
		planKey: text("planKey").notNull(),
		interval: text("interval").notNull(),
		idempotencyKey: text("idempotencyKey").notNull(),
		providerSessionId: text("providerSessionId"),
		providerOrderId: text("providerOrderId"),
		providerCheckoutUrl: text("providerCheckoutUrl"),
		checkoutRecovery: jsonb("checkoutRecovery"),
		attribution: jsonb("attribution"),
		activeScopeKey: text("activeScopeKey"),
		creditPackCatalogVersion: text("creditPackCatalogVersion"),
		creditPackPricingVersion: text("creditPackPricingVersion"),
		creditPackSubscriberEligibilityVersion: text("creditPackSubscriberEligibilityVersion"),
		creditPackBaseCredits: bigint("creditPackBaseCredits", { mode: "bigint" }),
		creditPackBonusCredits: bigint("creditPackBonusCredits", { mode: "bigint" }),
		creditPackTotalCredits: bigint("creditPackTotalCredits", { mode: "bigint" }),
		creditPackExpiryMonths: integer("creditPackExpiryMonths"),
		creditPackSubscriberBonusEligible: boolean("creditPackSubscriberBonusEligible"),
		creditPackSubscriberSubscriptionId: text("creditPackSubscriberSubscriptionId"),
		creditPackSubscriberPlanKey: text("creditPackSubscriberPlanKey"),
		creditPackEligibilityEvaluatedAt: timestamp("creditPackEligibilityEvaluatedAt", {
			withTimezone: true,
		}),
		status: paymentCheckoutIntentStatusEnum("status").default("CREATED").notNull(),
		expiresAt: timestamp("expiresAt", { withTimezone: true }),
		createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
		updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
	},
	(table) => [
		uniqueIndex("payment_checkout_intent_owner_idempotency_uidx").on(
			table.ownerType,
			table.ownerId,
			table.idempotencyKey,
		),
		uniqueIndex("payment_checkout_intent_provider_session_uidx").on(
			table.provider,
			table.providerSessionId,
		),
		uniqueIndex("payment_checkout_intent_provider_order_uidx").on(
			table.provider,
			table.providerOrderId,
		),
		uniqueIndex("payment_checkout_intent_activeScopeKey_uidx").on(table.activeScopeKey),
		index("payment_checkout_intent_billingPlanId_idx").on(table.billingPlanId),
		index("payment_checkout_intent_owner_plan_status_idx").on(
			table.ownerType,
			table.ownerId,
			table.planKey,
			table.interval,
			table.status,
		),
		index("payment_checkout_intent_expiry_status_idx").on(table.expiresAt, table.status),
		check(
			"payment_checkout_intent_credit_pack_snapshot",
			sql`(
				${table.productKind} = 'PLAN'
				AND ${table.creditPackCatalogVersion} IS NULL
				AND ${table.creditPackPricingVersion} IS NULL
				AND ${table.creditPackSubscriberEligibilityVersion} IS NULL
				AND ${table.creditPackBaseCredits} IS NULL
				AND ${table.creditPackBonusCredits} IS NULL
				AND ${table.creditPackTotalCredits} IS NULL
				AND ${table.creditPackExpiryMonths} IS NULL
				AND ${table.creditPackSubscriberBonusEligible} IS NULL
				AND ${table.creditPackSubscriberSubscriptionId} IS NULL
				AND ${table.creditPackSubscriberPlanKey} IS NULL
				AND ${table.creditPackEligibilityEvaluatedAt} IS NULL
				) OR (
					${table.productKind} = 'CREDIT_PACK'
					AND ${table.provider} IN ('paypal', 'waffo')
					AND ${table.interval} = 'one-time'
				AND NULLIF(${table.creditPackCatalogVersion}, '') IS NOT NULL
				AND NULLIF(${table.creditPackPricingVersion}, '') IS NOT NULL
				AND NULLIF(${table.creditPackSubscriberEligibilityVersion}, '') IS NOT NULL
				AND ${table.creditPackBaseCredits} > 0
				AND ${table.creditPackBonusCredits} >= 0
				AND ${table.creditPackTotalCredits} = ${table.creditPackBaseCredits} + ${table.creditPackBonusCredits}
				AND ${table.creditPackExpiryMonths} = 6
				AND ${table.creditPackSubscriberBonusEligible} IS NOT NULL
				AND ${table.creditPackEligibilityEvaluatedAt} IS NOT NULL
				AND (
					(${table.creditPackSubscriberBonusEligible} = false AND ${table.creditPackBonusCredits} = 0 AND ${table.creditPackSubscriberSubscriptionId} IS NULL AND ${table.creditPackSubscriberPlanKey} IS NULL)
					OR
					(${table.creditPackSubscriberBonusEligible} = true AND ${table.creditPackBonusCredits} > 0 AND NULLIF(${table.creditPackSubscriberSubscriptionId}, '') IS NOT NULL AND NULLIF(${table.creditPackSubscriberPlanKey}, '') IS NOT NULL)
				)
			)`,
		),
	],
);

export const paymentCheckoutIntentIdempotencyAlias = pgTable(
	"payment_checkout_intent_idempotency_alias",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		ownerType: ownerTypeEnum("ownerType").notNull(),
		ownerId: text("ownerId").notNull(),
		idempotencyKey: text("idempotencyKey").notNull(),
		checkoutIntentId: text("checkoutIntentId")
			.notNull()
			.references(() => paymentCheckoutIntent.id, { onDelete: "cascade" }),
		createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
	},
	(table) => [
		uniqueIndex("payment_checkout_intent_alias_owner_idempotency_uidx").on(
			table.ownerType,
			table.ownerId,
			table.idempotencyKey,
		),
		index("payment_checkout_intent_alias_checkoutIntentId_idx").on(table.checkoutIntentId),
	],
);

export const creditPackFulfillment = pgTable(
	"credit_pack_fulfillment",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		purchaseId: text("purchaseId").references(() => purchase.id, { onDelete: "set null" }),
		checkoutIntentId: text("checkoutIntentId")
			.notNull()
			.references(() => paymentCheckoutIntent.id, { onDelete: "restrict" }),
		billingPlanId: text("billingPlanId")
			.notNull()
			.references(() => billingPlan.id, { onDelete: "restrict" }),
		ownerType: ownerTypeEnum("ownerType").notNull(),
		ownerId: text("ownerId").notNull(),
		provider: text("provider").notNull(),
		providerOrderId: text("providerOrderId").notNull(),
		providerPaymentId: text("providerPaymentId").notNull(),
		paidAmountMicros: bigint("paidAmountMicros", { mode: "bigint" }).notNull(),
		currency: text("currency").notNull(),
		baseCredits: bigint("baseCredits", { mode: "bigint" }).notNull(),
		bonusCredits: bigint("bonusCredits", { mode: "bigint" }).notNull(),
		grantedCredits: bigint("grantedCredits", { mode: "bigint" }).notNull(),
		refundedAmountMicros: bigint("refundedAmountMicros", { mode: "bigint" }).default(0n).notNull(),
		refundedCredits: bigint("refundedCredits", { mode: "bigint" }).default(0n).notNull(),
		grantReferenceKey: text("grantReferenceKey").notNull(),
		paidAt: timestamp("paidAt", { withTimezone: true }).notNull(),
		expiresAt: timestamp("expiresAt", { withTimezone: true }).notNull(),
		status: creditPackFulfillmentStatusEnum("status").default("FULFILLED").notNull(),
		fulfilledAt: timestamp("fulfilledAt", { withTimezone: true }).defaultNow().notNull(),
		updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
	},
	(table) => [
		uniqueIndex("credit_pack_fulfillment_purchaseId_uidx").on(table.purchaseId),
		uniqueIndex("credit_pack_fulfillment_checkoutIntentId_uidx").on(table.checkoutIntentId),
		uniqueIndex("credit_pack_fulfillment_provider_payment_uidx").on(
			table.provider,
			table.providerPaymentId,
		),
		uniqueIndex("credit_pack_fulfillment_grantReferenceKey_uidx").on(table.grantReferenceKey),
		uniqueIndex("credit_pack_fulfillment_provider_order_uidx").on(
			table.provider,
			table.providerOrderId,
		),
		index("credit_pack_fulfillment_owner_fulfilled_idx").on(
			table.ownerType,
			table.ownerId,
			table.fulfilledAt,
			table.id,
		),
		index("credit_pack_fulfillment_status_fulfilled_idx").on(table.status, table.fulfilledAt),
		index("credit_pack_fulfillment_expiresAt_idx").on(table.expiresAt),
		check(
			"credit_pack_fulfillment_values",
			sql`${table.provider} IN ('paypal', 'waffo') AND ${table.paidAmountMicros} > 0 AND ${table.baseCredits} > 0 AND ${table.bonusCredits} >= 0 AND ${table.grantedCredits} = ${table.baseCredits} + ${table.bonusCredits} AND ${table.refundedAmountMicros} >= 0 AND ${table.refundedAmountMicros} <= ${table.paidAmountMicros} AND ${table.refundedCredits} >= 0 AND ${table.refundedCredits} <= ${table.grantedCredits} AND ${table.expiresAt} > ${table.paidAt}`,
		),
		check(
			"credit_pack_fulfillment_status_totals",
			sql`(${table.status} = 'FULFILLED' AND ${table.refundedAmountMicros} = 0) OR (${table.status} = 'PARTIALLY_REFUNDED' AND ${table.refundedAmountMicros} > 0 AND ${table.refundedAmountMicros} < ${table.paidAmountMicros}) OR (${table.status} = 'REFUNDED' AND ${table.refundedAmountMicros} = ${table.paidAmountMicros})`,
		),
	],
);

export const creditPackAdjustment = pgTable(
	"credit_pack_adjustment",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		fulfillmentId: text("fulfillmentId")
			.notNull()
			.references(() => creditPackFulfillment.id, { onDelete: "restrict" }),
		provider: text("provider").notNull(),
		providerAdjustmentId: text("providerAdjustmentId").notNull(),
		amountMicros: bigint("amountMicros", { mode: "bigint" }).notNull(),
		currency: text("currency").notNull(),
		status: creditPackAdjustmentStatusEnum("status").notNull(),
		providerCreatedAt: timestamp("providerCreatedAt", { withTimezone: true }).notNull(),
		lastProviderChangeAt: timestamp("lastProviderChangeAt", { withTimezone: true }).notNull(),
		lastProviderChangeId: text("lastProviderChangeId").notNull(),
		finalizedCredits: bigint("finalizedCredits", { mode: "bigint" }).default(0n).notNull(),
		creditsFinalizedAt: timestamp("creditsFinalizedAt", { withTimezone: true }),
		refundReferenceKey: text("refundReferenceKey"),
		createdAt: timestamp("createdAt", { withTimezone: true }).defaultNow().notNull(),
		updatedAt: timestamp("updatedAt", { withTimezone: true }).defaultNow().notNull(),
	},
	(table) => [
		uniqueIndex("credit_pack_adjustment_provider_id_uidx").on(
			table.provider,
			table.providerAdjustmentId,
		),
		uniqueIndex("credit_pack_adjustment_refundReferenceKey_uidx").on(table.refundReferenceKey),
		index("credit_pack_adjustment_fulfillment_status_idx").on(table.fulfillmentId, table.status),
		index("credit_pack_adjustment_status_finalized_idx").on(table.status, table.creditsFinalizedAt),
		check(
			"credit_pack_adjustment_values",
			sql`${table.provider} IN ('paypal', 'waffo') AND ${table.amountMicros} > 0 AND ${table.finalizedCredits} >= 0 AND ((${table.status} = 'SUCCEEDED' AND ((${table.creditsFinalizedAt} IS NULL AND ${table.finalizedCredits} = 0 AND ${table.refundReferenceKey} IS NULL) OR (${table.creditsFinalizedAt} IS NOT NULL AND ${table.refundReferenceKey} IS NOT NULL))) OR (${table.status} <> 'SUCCEEDED' AND ${table.creditsFinalizedAt} IS NULL AND ${table.finalizedCredits} = 0 AND ${table.refundReferenceKey} IS NULL))`,
		),
	],
);

export const notification = pgTable(
	"notification",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		userId: text("userId")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		type: notificationTypeEnum("type").notNull(),
		data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
		link: text("link"),
		read: boolean("read").notNull().default(false),
		createdAt: timestamp("createdAt").defaultNow().notNull(),
		updatedAt: timestamp("updatedAt")
			.defaultNow()
			.$onUpdate(() => /* @__PURE__ */ new Date())
			.notNull(),
	},
	(table) => [index("notification_userId_idx").on(table.userId)],
);

export const userNotificationPreference = pgTable(
	"user_notification_preference",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		userId: text("userId")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		type: notificationTypeEnum("type").notNull(),
		target: notificationTargetEnum("target").notNull(),
		createdAt: timestamp("createdAt").defaultNow().notNull(),
	},
	(table) => [
		index("user_notification_preference_userId_idx").on(table.userId),
		uniqueIndex("user_notification_preference_user_type_target_uidx").on(
			table.userId,
			table.type,
			table.target,
		),
	],
);

export const inviteRewardLinkRelations = relations(inviteRewardLink, ({ one }) => ({
	owner: one(user, { fields: [inviteRewardLink.ownerId], references: [user.id] }),
}));

export const userRelations = relations(user, ({ many, one }) => ({
	inviteRewardLink: one(inviteRewardLink),
	growthEvents: many(growthEvent),
	sessions: many(session),
	accounts: many(account),
	passkeys: many(passkey),
	members: many(member),
	invitations: many(invitation),
	twoFactors: many(twoFactor),
	purchases: many(purchase),
	notifications: many(notification),
	notificationPreferences: many(userNotificationPreference),
	supportTickets: many(supportTicket),
}));

export const sessionRelations = relations(session, ({ one }) => ({
	user: one(user, {
		fields: [session.userId],
		references: [user.id],
	}),
}));

export const accountRelations = relations(account, ({ one }) => ({
	user: one(user, {
		fields: [account.userId],
		references: [user.id],
	}),
}));

export const passkeyRelations = relations(passkey, ({ one }) => ({
	user: one(user, {
		fields: [passkey.userId],
		references: [user.id],
	}),
}));

export const organizationRelations = relations(organization, ({ many }) => ({
	members: many(member),
	invitations: many(invitation),

	purchases: many(purchase),
	supportTickets: many(supportTicket),
}));

export const memberRelations = relations(member, ({ one }) => ({
	organization: one(organization, {
		fields: [member.organizationId],
		references: [organization.id],
	}),
	user: one(user, {
		fields: [member.userId],
		references: [user.id],
	}),
}));

export const invitationRelations = relations(invitation, ({ one }) => ({
	organization: one(organization, {
		fields: [invitation.organizationId],
		references: [organization.id],
	}),
	user: one(user, {
		fields: [invitation.inviterId],
		references: [user.id],
	}),
}));

export const twoFactorRelations = relations(twoFactor, ({ one }) => ({
	user: one(user, {
		fields: [twoFactor.userId],
		references: [user.id],
	}),
}));

export const purchaseRelations = relations(purchase, ({ one }) => ({
	mediaSubscription: one(subscription),
	organization: one(organization, {
		fields: [purchase.organizationId],
		references: [organization.id],
	}),
	user: one(user, {
		fields: [purchase.userId],
		references: [user.id],
	}),
	creditPackFulfillment: one(creditPackFulfillment),
}));

export const subscriptionRelations = relations(subscription, ({ one }) => ({
	purchase: one(purchase, { fields: [subscription.purchaseId], references: [purchase.id] }),
	plan: one(billingPlan, { fields: [subscription.planId], references: [billingPlan.id] }),
}));

export const billingPlanRelations = relations(billingPlan, ({ many }) => ({
	subscriptions: many(subscription),
	checkoutIntents: many(paymentCheckoutIntent),
	creditPackFulfillments: many(creditPackFulfillment),
}));

export const paymentCheckoutIntentRelations = relations(paymentCheckoutIntent, ({ one, many }) => ({
	billingPlan: one(billingPlan, {
		fields: [paymentCheckoutIntent.billingPlanId],
		references: [billingPlan.id],
	}),
	creditPackFulfillment: one(creditPackFulfillment),
	idempotencyAliases: many(paymentCheckoutIntentIdempotencyAlias),
}));

export const paymentCheckoutIntentIdempotencyAliasRelations = relations(
	paymentCheckoutIntentIdempotencyAlias,
	({ one }) => ({
		checkoutIntent: one(paymentCheckoutIntent, {
			fields: [paymentCheckoutIntentIdempotencyAlias.checkoutIntentId],
			references: [paymentCheckoutIntent.id],
		}),
	}),
);

export const creditPackFulfillmentRelations = relations(creditPackFulfillment, ({ one, many }) => ({
	purchase: one(purchase, {
		fields: [creditPackFulfillment.purchaseId],
		references: [purchase.id],
	}),
	checkoutIntent: one(paymentCheckoutIntent, {
		fields: [creditPackFulfillment.checkoutIntentId],
		references: [paymentCheckoutIntent.id],
	}),
	billingPlan: one(billingPlan, {
		fields: [creditPackFulfillment.billingPlanId],
		references: [billingPlan.id],
	}),
	adjustments: many(creditPackAdjustment),
}));

export const creditPackAdjustmentRelations = relations(creditPackAdjustment, ({ one }) => ({
	fulfillment: one(creditPackFulfillment, {
		fields: [creditPackAdjustment.fulfillmentId],
		references: [creditPackFulfillment.id],
	}),
}));

export const notificationRelations = relations(notification, ({ one }) => ({
	user: one(user, {
		fields: [notification.userId],
		references: [user.id],
	}),
}));

export const userNotificationPreferenceRelations = relations(
	userNotificationPreference,
	({ one }) => ({
		user: one(user, {
			fields: [userNotificationPreference.userId],
			references: [user.id],
		}),
	}),
);

// Durable moderation outages and administrator review; private media stays in the existing lifecycle.
export const moderationIncident = pgTable(
	"moderation_incident",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		activeKey: text("activeKey").unique(),
		provider: text("provider").notNull(),
		stage: text("stage").notNull(),
		status: text("status").notNull().default("OPEN"),
		lastErrorCode: text("lastErrorCode").notNull(),
		failureCount: integer("failureCount").notNull().default(0),
		firstFailureAt: timestamp("firstFailureAt", { withTimezone: true, precision: 3 }).notNull(),
		lastFailureAt: timestamp("lastFailureAt", { withTimezone: true, precision: 3 }).notNull(),
		recoveredAt: timestamp("recoveredAt", { withTimezone: true, precision: 3 }),
		acknowledgedAt: timestamp("acknowledgedAt", { withTimezone: true, precision: 3 }),
		alertedAt: timestamp("alertedAt", { withTimezone: true, precision: 3 }),
		acknowledgedBy: text("acknowledgedBy"),
	},
	(table) => [
		index("moderation_incident_status_lastFailureAt_idx").on(table.status, table.lastFailureAt),
	],
);
export const moderationReview = pgTable(
	"moderation_review",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		targetType: text("targetType").notNull(),
		targetId: text("targetId").notNull(),
		provider: text("provider").notNull(),
		stage: text("stage").notNull(),
		attemptEpoch: text("attemptEpoch").notNull(),
		lastErrorCode: text("lastErrorCode").notNull(),
		incidentId: text("incidentId").references(() => moderationIncident.id, {
			onDelete: "set null",
		}),
		status: text("status").notNull().default("RETRYING"),
		bypassed: boolean("bypassed").notNull().default(false),
		failureCount: integer("failureCount").notNull().default(0),
		observedFailures: integer("observedFailures").notNull().default(0),
		version: integer("version").notNull().default(0),
		firstFailureAt: timestamp("firstFailureAt", { withTimezone: true, precision: 3 }).notNull(),
		lastFailureAt: timestamp("lastFailureAt", { withTimezone: true, precision: 3 }).notNull(),
		updatedAt: timestamp("updatedAt", { withTimezone: true, precision: 3 })
			.notNull()
			.$onUpdate(() => new Date()),
		resolvedAt: timestamp("resolvedAt", { withTimezone: true, precision: 3 }),
		resolvedBy: text("resolvedBy"),
		resolutionReason: text("resolutionReason"),
	},
	(table) => [
		uniqueIndex("moderation_review_targetType_targetId_key").on(table.targetType, table.targetId),
		index("moderation_review_status_updatedAt_idx").on(table.status, table.updatedAt),
	],
);
export const moderationIncidentTarget = pgTable(
	"moderation_incident_target",
	{
		incidentId: text("incidentId")
			.notNull()
			.references(() => moderationIncident.id, { onDelete: "cascade" }),
		targetType: text("targetType").notNull(),
		targetId: text("targetId").notNull(),
	},
	(table) => [primaryKey({ columns: [table.incidentId, table.targetType, table.targetId] })],
);

// Machine principals are separate from Better Auth users and cannot sign in.
export const adminServiceAccount = pgTable(
	"admin_service_account",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		name: text("name").notNull(),
		scope: jsonb("scope").notNull(),
		scopeKey: text("scopeKey").notNull(),
		permissions: text("permissions").array().default([]).notNull(),
		disabledAt: timestamp("disabledAt", { withTimezone: true, precision: 3 }),
		createdByUserId: text("createdByUserId").notNull(),
		createdAt: timestamp("createdAt", { withTimezone: true, precision: 3 }).defaultNow().notNull(),
		updatedAt: timestamp("updatedAt", { withTimezone: true, precision: 3 })
			.$onUpdate(() => new Date())
			.notNull(),
	},
	(table) => [
		index("admin_service_account_scopeKey_createdAt_idx").on(table.scopeKey, table.createdAt),
	],
);

export const adminApiKey = pgTable(
	"admin_api_key",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		serviceAccountId: text("serviceAccountId")
			.notNull()
			.references(() => adminServiceAccount.id, { onDelete: "restrict", onUpdate: "cascade" }),
		name: text("name").notNull(),
		keyHash: text("keyHash").notNull().unique(),
		keyPrefix: text("keyPrefix").notNull(),
		expiresAt: timestamp("expiresAt", { withTimezone: true, precision: 3 }).notNull(),
		revokedAt: timestamp("revokedAt", { withTimezone: true, precision: 3 }),
		lastUsedAt: timestamp("lastUsedAt", { withTimezone: true, precision: 3 }),
		createdByUserId: text("createdByUserId").notNull(),
		createdAt: timestamp("createdAt", { withTimezone: true, precision: 3 }).defaultNow().notNull(),
	},
	(table) => [
		index("admin_api_key_serviceAccountId_createdAt_idx").on(
			table.serviceAccountId,
			table.createdAt,
		),
	],
);

// Execution journal only; financial entries remain in the existing credit ledger.
export const adminExecution = pgTable(
	"admin_execution",
	{
		id: text("id").primaryKey(),
		actorId: text("actorId").notNull(),
		actorType: text("actorType").notNull(),
		credentialId: text("credentialId"),
		scope: jsonb("scope").notNull(),
		scopeKey: text("scopeKey").notNull(),
		operation: text("operation").notNull(),
		inputHash: text("inputHash").notNull(),
		targetId: text("targetId"),
		status: text("status").notNull(),
		response: jsonb("response"),
		errorCode: text("errorCode"),
		createdAt: timestamp("createdAt", { withTimezone: true, precision: 3 }).defaultNow().notNull(),
		completedAt: timestamp("completedAt", { withTimezone: true, precision: 3 }),
	},
	(table) => [
		index("admin_execution_actorId_scopeKey_createdAt_idx").on(
			table.actorId,
			table.scopeKey,
			table.createdAt,
		),
		index("admin_execution_operation_createdAt_idx").on(table.operation, table.createdAt),
	],
);

export const adminBotConfig = pgTable("admin_bot_config", {
	id: text("id").primaryKey(),
	payload: jsonb("payload").notNull(),
	encryptedSecrets: text("encryptedSecrets"),
	version: integer("version").default(1).notNull(),
	updatedBy: text("updatedBy").notNull(),
	createdAt: timestamp("createdAt", { withTimezone: true, precision: 3 }).defaultNow().notNull(),
	updatedAt: timestamp("updatedAt", { withTimezone: true, precision: 3 })
		.$onUpdate(() => new Date())
		.notNull(),
});

// Once-only best-effort delivery claim, not a reliable retry queue.
export const adminBotReceipt = pgTable("admin_bot_receipt", {
	id: text("id").primaryKey(),
	eventKey: text("eventKey").notNull().unique(),
	event: text("event").notNull(),
	status: text("status").notNull(),
	results: jsonb("results"),
	createdAt: timestamp("createdAt", { withTimezone: true, precision: 3 }).defaultNow().notNull(),
	completedAt: timestamp("completedAt", { withTimezone: true, precision: 3 }),
});

export const supportTicket = pgTable(
	"support_ticket",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		createdByUserId: text("createdByUserId").references(() => user.id, {
			onDelete: "cascade",
			onUpdate: "cascade",
		}),
		organizationId: text("organizationId").references(() => organization.id, {
			onDelete: "cascade",
			onUpdate: "cascade",
		}),
		subject: text("subject").notNull(),
		status: text("status").default("OPEN").notNull(),
		requestKey: text("requestKey").notNull(),
		createdAt: timestamp("createdAt", { withTimezone: true, precision: 3 }).defaultNow().notNull(),
		updatedAt: timestamp("updatedAt", { withTimezone: true, precision: 3 })
			.$onUpdate(() => new Date())
			.notNull(),
		feedbackKey: text("feedbackKey").unique(),
		feedbackEmail: text("feedbackEmail"),
	},
	(table) => [
		uniqueIndex("support_ticket_createdByUserId_requestKey_key").on(
			table.createdByUserId,
			table.requestKey,
		),
		index("support_ticket_createdByUserId_updatedAt_idx").on(
			table.createdByUserId,
			table.updatedAt,
		),
		index("support_ticket_organizationId_updatedAt_idx").on(table.organizationId, table.updatedAt),
		index("support_ticket_status_updatedAt_idx").on(table.status, table.updatedAt),
	],
);

export const supportTicketMessage = pgTable(
	"support_ticket_message",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		ticketId: text("ticketId")
			.notNull()
			.references(() => supportTicket.id, { onDelete: "cascade", onUpdate: "cascade" }),
		authorType: text("authorType").notNull(),
		authorId: text("authorId").notNull(),
		body: text("body").notNull(),
		requestKey: text("requestKey").notNull(),
		createdAt: timestamp("createdAt", { withTimezone: true, precision: 3 }).defaultNow().notNull(),
	},
	(table) => [
		uniqueIndex("support_ticket_message_ticketId_requestKey_key").on(
			table.ticketId,
			table.requestKey,
		),
		index("support_ticket_message_ticketId_createdAt_idx").on(table.ticketId, table.createdAt),
	],
);

export const adminRefundRequest = pgTable(
	"admin_refund_request",
	{
		id: text("id")
			.$defaultFn(() => cuid())
			.primaryKey(),
		paymentKey: text("paymentKey").notNull().unique(),
		orderNo: text("orderNo").notNull(),
		ownerType: ownerTypeEnum("ownerType").notNull(),
		ownerId: text("ownerId").notNull(),
		provider: text("provider").notNull(),
		providerEnvironment: text("providerEnvironment").notNull(),
		productKind: paymentProductKindEnum("productKind").notNull(),
		providerPaymentId: text("providerPaymentId").notNull(),
		providerOrderId: text("providerOrderId"),
		subscriptionId: text("subscriptionId"),
		amountMicros: bigint("amountMicros", { mode: "bigint" }).notNull(),
		currency: text("currency").notNull(),
		status: text("status").default("PENDING").notNull(),
		providerRequestId: text("providerRequestId").notNull().unique(),
		providerRefundId: text("providerRefundId"),
		reason: text("reason"),
		cancelSubscription: boolean("cancelSubscription").default(false).notNull(),
		requestedBy: text("requestedBy").notNull(),
		processingToken: text("processingToken"),
		processingLeasedUntil: timestamp("processingLeasedUntil", {
			withTimezone: true,
			precision: 3,
		}),
		providerAcceptedAt: timestamp("providerAcceptedAt", { withTimezone: true, precision: 3 }),
		completedAt: timestamp("completedAt", { withTimezone: true, precision: 3 }),
		lastError: text("lastError"),
		result: jsonb("result"),
		createdAt: timestamp("createdAt", { withTimezone: true, precision: 3 }).defaultNow().notNull(),
		updatedAt: timestamp("updatedAt", { withTimezone: true, precision: 3 })
			.$onUpdate(() => new Date())
			.notNull(),
	},
	(table) => [
		index("admin_refund_request_ownerType_ownerId_createdAt_idx").on(
			table.ownerType,
			table.ownerId,
			table.createdAt,
		),
		index("admin_refund_request_status_updatedAt_idx").on(table.status, table.updatedAt),
	],
);

export const adminServiceAccountRelations = relations(adminServiceAccount, ({ many }) => ({
	keys: many(adminApiKey),
}));

export const adminApiKeyRelations = relations(adminApiKey, ({ one }) => ({
	account: one(adminServiceAccount, {
		fields: [adminApiKey.serviceAccountId],
		references: [adminServiceAccount.id],
	}),
}));

export const supportTicketRelations = relations(supportTicket, ({ one, many }) => ({
	createdByUser: one(user, {
		fields: [supportTicket.createdByUserId],
		references: [user.id],
	}),
	organization: one(organization, {
		fields: [supportTicket.organizationId],
		references: [organization.id],
	}),
	messages: many(supportTicketMessage),
}));

export const supportTicketMessageRelations = relations(supportTicketMessage, ({ one }) => ({
	ticket: one(supportTicket, {
		fields: [supportTicketMessage.ticketId],
		references: [supportTicket.id],
	}),
}));

export const growthEvent = pgTable(
	"growth_event",
	{
		id: text("id").primaryKey(),
		sessionHash: text("sessionHash").notNull(),
		userId: text("userId").references(() => user.id, { onDelete: "cascade", onUpdate: "cascade" }),
		internal: boolean("internal").notNull().default(false),
		name: text("name").notNull(),
		path: text("path"),
		source: text("source"),
		medium: text("medium"),
		campaign: text("campaign"),
		device: text("device").notNull(),
		productKind: text("productKind"),
		errorCategory: text("errorCategory"),
		diagnostics: jsonb("diagnostics"),
		createdAt: timestamp("createdAt", { withTimezone: true, precision: 3 }).defaultNow().notNull(),
	},
	(table) => [
		index("growth_event_createdAt_idx").on(table.createdAt),
		index("growth_event_sessionHash_createdAt_idx").on(table.sessionHash, table.createdAt),
		index("growth_event_userId_createdAt_idx").on(table.userId, table.createdAt),
	],
);

export const growthEventRelations = relations(growthEvent, ({ one }) => ({
	user: one(user, { fields: [growthEvent.userId], references: [user.id] }),
}));

export const trafficAggregate = pgTable(
	"traffic_aggregate",
	{
		hour: timestamp("hour", { withTimezone: true, precision: 3 }).notNull(),
		path: text("path").notNull(),
		source: text("source").notNull(),
		device: text("device").notNull(),
		views: integer("views").notNull().default(0),
	},
	(table) => [primaryKey({ columns: [table.hour, table.path, table.source, table.device] })],
);

export const mediaOutputOrigin = pgTable(
	"media_output_origin",
	{
		assetId: text("assetId").primaryKey(),
		url: text("url").notNull(),
		archiveState: text("archiveState").notNull().default("PENDING"),
		archiveChecksum: text("archiveChecksum"),
		archiveBytes: bigint("archiveBytes", { mode: "bigint" }),
		archivedAt: timestamp("archivedAt", { withTimezone: true, precision: 3 }),
		leaseToken: text("leaseToken"),
		leasedUntil: timestamp("leasedUntil", { withTimezone: true, precision: 3 }),
		attempts: integer("attempts").notNull().default(0),
		lastErrorCode: text("lastErrorCode"),
		createdAt: timestamp("createdAt", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
	},
	(table) => [
		index("media_output_origin_archiveState_leasedUntil_idx").on(
			table.archiveState,
			table.leasedUntil,
		),
	],
);
