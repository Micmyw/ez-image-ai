import { getTableConfig as getMySqlTableConfig } from "drizzle-orm/mysql-core";
import { getTableConfig as getPostgresTableConfig } from "drizzle-orm/pg-core";
import { getTableConfig as getSqliteTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";

import {
	paymentCheckoutIntent as mySqlCheckoutIntent,
	paymentCheckoutIntentIdempotencyAlias as mySqlCheckoutIntentAlias,
	paymentCustomer as mySqlPaymentCustomer,
	purchase as mySqlPurchase,
	subscription as mySqlSubscription,
	user as mySqlUser,
} from "./schema/mysql";
import {
	paymentCheckoutIntent as postgresCheckoutIntent,
	paymentCheckoutIntentIdempotencyAlias as postgresCheckoutIntentAlias,
	paymentCustomer as postgresPaymentCustomer,
	purchase as postgresPurchase,
	subscription as postgresSubscription,
	user as postgresUser,
} from "./schema/postgres";
import {
	paymentCheckoutIntent as sqliteCheckoutIntent,
	paymentCheckoutIntentIdempotencyAlias as sqliteCheckoutIntentAlias,
	paymentCustomer as sqlitePaymentCustomer,
	purchase as sqlitePurchase,
	subscription as sqliteSubscription,
	user as sqliteUser,
} from "./schema/sqlite";

describe("provider-aware payment schema parity", () => {
	it("keeps registration and payment attribution optional in every Drizzle variant", () => {
		const configs = [
			...[
				getPostgresTableConfig(postgresUser),
				getMySqlTableConfig(mySqlUser),
				getSqliteTableConfig(sqliteUser),
			].map((config) => ({ config, field: "registrationAttribution" })),
			...[
				getPostgresTableConfig(postgresCheckoutIntent),
				getMySqlTableConfig(mySqlCheckoutIntent),
				getSqliteTableConfig(sqliteCheckoutIntent),
				getPostgresTableConfig(postgresPurchase),
				getMySqlTableConfig(mySqlPurchase),
				getSqliteTableConfig(sqlitePurchase),
			].map((config) => ({ config, field: "attribution" })),
		];
		for (const { config, field } of configs) {
			const column = config.columns.find((item) => item.name === field);
			expect(column).toBeDefined();
			expect(column!.notNull).toBe(false);
			expect(column!.hasDefault).toBe(false);
		}
	});

	it("indexes account and billing plan lookups without restricting repeat purchases", () => {
		for (const [table, field] of [
			[getPostgresTableConfig(postgresPurchase), "userId"],
			[getMySqlTableConfig(mySqlPurchase), "userId"],
			[getSqliteTableConfig(sqlitePurchase), "userId"],
			[getPostgresTableConfig(postgresSubscription), "planId"],
			[getMySqlTableConfig(mySqlSubscription), "planId"],
			[getSqliteTableConfig(sqliteSubscription), "planId"],
			[getPostgresTableConfig(postgresCheckoutIntent), "billingPlanId"],
			[getMySqlTableConfig(mySqlCheckoutIntent), "billingPlanId"],
			[getSqliteTableConfig(sqliteCheckoutIntent), "billingPlanId"],
		] as const) {
			const index = table.indexes.find(
				(entry) => entry.config.name === `${table.name}_${field}_idx`,
			);
			expect(index?.config.unique).toBeFalsy();
			expect(index?.config.columns).toMatchObject([{ name: field }]);
		}
	});
	it("scopes purchase and subscription identities by provider in every Drizzle variant", () => {
		const configs = [
			getPostgresTableConfig(postgresPurchase),
			getMySqlTableConfig(mySqlPurchase),
			getSqliteTableConfig(sqlitePurchase),
			getPostgresTableConfig(postgresSubscription),
			getMySqlTableConfig(mySqlSubscription),
			getSqliteTableConfig(sqliteSubscription),
		];

		for (const config of configs) {
			expect(config.columns.map((column) => column.name)).toContain("provider");
			expect(config.indexes.some((index) => index.config.unique)).toBe(true);
		}
	});

	it("declares owner-scoped customer and checkout intent tables in every Drizzle variant", () => {
		const configs = [
			getPostgresTableConfig(postgresPaymentCustomer),
			getMySqlTableConfig(mySqlPaymentCustomer),
			getSqliteTableConfig(sqlitePaymentCustomer),
			getPostgresTableConfig(postgresCheckoutIntent),
			getMySqlTableConfig(mySqlCheckoutIntent),
			getSqliteTableConfig(sqliteCheckoutIntent),
		];

		for (const config of configs) {
			expect(config.columns.map((column) => column.name)).toEqual(
				expect.arrayContaining(["provider", "ownerType", "ownerId"]),
			);
			expect(config.indexes.some((index) => index.config.unique)).toBe(true);
		}
	});

	it("keeps checkout session and provider order identities separate in every Drizzle variant", () => {
		const configs = [
			getPostgresTableConfig(postgresCheckoutIntent),
			getMySqlTableConfig(mySqlCheckoutIntent),
			getSqliteTableConfig(sqliteCheckoutIntent),
		];

		for (const config of configs) {
			expect(config.columns.map((column) => column.name)).toEqual(
				expect.arrayContaining(["providerSessionId", "providerOrderId"]),
			);
			expect(
				config.indexes.some((index) => {
					if (!index.config.unique) return false;
					const columns = index.config.columns.map((column) =>
						"name" in column ? column.name : null,
					);
					return columns[0] === "provider" && columns[1] === "providerOrderId";
				}),
			).toBe(true);
		}
	});

	it("persists owner-scoped idempotency aliases with cascading checkout ownership", () => {
		const configs = [
			getPostgresTableConfig(postgresCheckoutIntentAlias),
			getMySqlTableConfig(mySqlCheckoutIntentAlias),
			getSqliteTableConfig(sqliteCheckoutIntentAlias),
		];

		for (const config of configs) {
			expect(config.columns.map((column) => column.name)).toEqual(
				expect.arrayContaining(["ownerType", "ownerId", "idempotencyKey", "checkoutIntentId"]),
			);
			expect(
				config.indexes.some((index) => {
					if (!index.config.unique) return false;
					const columns = index.config.columns.map((column) =>
						"name" in column ? column.name : null,
					);
					return columns.join(":") === "ownerType:ownerId:idempotencyKey";
				}),
			).toBe(true);
			expect(config.foreignKeys.some((foreignKey) => foreignKey.onDelete === "cascade")).toBe(true);
		}
	});
});
