-- Furthest Tasker sign-up wizard step reached + admin reminder bookkeeping.
ALTER TABLE "Users" ADD COLUMN IF NOT EXISTS "onboardingStep" VARCHAR(32);
ALTER TABLE "Users" ADD COLUMN IF NOT EXISTS "onboardingStepAt" TIMESTAMPTZ(6);
ALTER TABLE "Users" ADD COLUMN IF NOT EXISTS "onboardingReminderAt" TIMESTAMPTZ(6);
ALTER TABLE "Users" ADD COLUMN IF NOT EXISTS "onboardingReminderCount" INTEGER NOT NULL DEFAULT 0;
