-- When the reply deadline counts from: the opening, moved forward by the time spent waiting for the
-- user, and restarted when a ticket is reopened. Additive only.
ALTER TABLE "SupportTickets" ADD COLUMN "slaStartAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP;

UPDATE "SupportTickets" SET "slaStartAt" = "createdAt";
