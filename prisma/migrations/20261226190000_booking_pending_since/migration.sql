-- When a booking last went back to 'pending' (reschedule or admin reassignment), so the
-- Tasker response window restarts from there instead of from the original creation date.
ALTER TABLE "Bookings" ADD COLUMN "pendingSince" TIMESTAMPTZ(6);

-- Rescheduled requests that are waiting for an answer right now get their full window too.
UPDATE "Bookings" SET "pendingSince" = "rescheduledAt" WHERE "status" = 'pending' AND "rescheduledAt" IS NOT NULL;
