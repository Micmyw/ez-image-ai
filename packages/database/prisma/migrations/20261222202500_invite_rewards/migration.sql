BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.invite_reward_link (
    "ownerId" TEXT PRIMARY KEY REFERENCES public."user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "code" TEXT NOT NULL UNIQUE CHECK ("code" ~ '^[0-9a-f]{32}$'),
    "firstBrowserHash" TEXT NOT NULL CHECK ("firstBrowserHash" ~ '^[0-9a-f]{64}$'),
    "previousBrowserHash" TEXT CHECK ("previousBrowserHash" ~ '^[0-9a-f]{64}$'),
    "latestBrowserHash" TEXT CHECK ("latestBrowserHash" ~ '^[0-9a-f]{64}$'),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Preserve receipts after user deletion. NULL slots are unverified/pending registrations.
-- The unique slot and range bound the number of grants even if sign-ins race.
CREATE TABLE public.invite_reward_registration (
    "inviteeId" TEXT PRIMARY KEY,
    "inviterId" TEXT NOT NULL,
    "browserHash" TEXT NOT NULL UNIQUE CHECK ("browserHash" ~ '^[0-9a-f]{64}$'),
    "rewardSlot" INTEGER,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT invite_reward_registration_distinct_users CHECK ("inviterId" <> "inviteeId"),
    CONSTRAINT invite_reward_registration_slot_range CHECK ("rewardSlot" BETWEEN 1 AND 5),
    CONSTRAINT "invite_reward_registration_inviterId_rewardSlot_key" UNIQUE ("inviterId","rewardSlot")
);

ALTER TABLE public.invite_reward_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invite_reward_registration ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.invite_reward_link, public.invite_reward_registration FROM PUBLIC;

DO $invite_rewards$
DECLARE api_role TEXT;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ezpic_app') THEN
        REVOKE ALL ON TABLE public.invite_reward_link, public.invite_reward_registration FROM ezpic_app;
        GRANT SELECT, INSERT, UPDATE ("latestBrowserHash", "previousBrowserHash")
            ON TABLE public.invite_reward_link TO ezpic_app;
        GRANT SELECT, INSERT, UPDATE ("rewardSlot")
            ON TABLE public.invite_reward_registration TO ezpic_app;

        CREATE POLICY invite_reward_link_access ON public.invite_reward_link
            FOR ALL TO ezpic_app USING (true) WITH CHECK (true);
        -- In the owner-based deployment the application would otherwise bypass these policies.
        IF current_user = 'ezpic_app' THEN
            ALTER TABLE public.invite_reward_registration FORCE ROW LEVEL SECURITY;
        END IF;
        CREATE POLICY invite_reward_registration_read ON public.invite_reward_registration
            FOR SELECT TO ezpic_app USING (true);
        CREATE POLICY invite_reward_registration_bind ON public.invite_reward_registration
            FOR INSERT TO ezpic_app WITH CHECK ("rewardSlot" IS NULL);
        CREATE POLICY invite_reward_registration_settle ON public.invite_reward_registration
            FOR UPDATE TO ezpic_app USING ("rewardSlot" IS NULL) WITH CHECK ("rewardSlot" IS NOT NULL);
    END IF;
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON TABLE public.invite_reward_link, public.invite_reward_registration FROM %I', api_role);
        END IF;
    END LOOP;
END;
$invite_rewards$;
COMMIT;
