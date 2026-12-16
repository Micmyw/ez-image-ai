import { Prisma } from "#prisma-runtime-client";

export function disabledCatalogKeysSql(keys: readonly string[]) {
	return keys.length
		? Prisma.sql`ARRAY(SELECT "configKey" FROM runtime_config_override
			WHERE active AND value='false'::jsonb AND "configKey"=ANY(${keys}::text[]))`
		: Prisma.sql`ARRAY[]::text[]`;
}
