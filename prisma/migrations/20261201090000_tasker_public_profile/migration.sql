-- Tasker public profile (client feedback 2026-12-01): tagline + cover photo,
-- per-service description, and data-driven trust badges.
ALTER TABLE "Users" ADD COLUMN IF NOT EXISTS "tagline" VARCHAR(80);
ALTER TABLE "Users" ADD COLUMN IF NOT EXISTS "coverPhoto" VARCHAR(1000);

ALTER TABLE "UserServices" ADD COLUMN IF NOT EXISTS "description" VARCHAR(300);

ALTER TABLE "TaskerProfiles" ADD COLUMN IF NOT EXISTS "trustBadges" JSONB;
ALTER TABLE "TaskerProfiles" ADD COLUMN IF NOT EXISTS "trustBadgesOverride" JSONB;
ALTER TABLE "TaskerProfiles" ADD COLUMN IF NOT EXISTS "trustBadgesComputedAt" TIMESTAMPTZ(6);
ALTER TABLE "TaskerProfiles" ADD COLUMN IF NOT EXISTS "responseTimeMinutes" INTEGER;
