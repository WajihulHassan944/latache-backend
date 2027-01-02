-- AI help on tickets, saved replies, and richer assistant answers. Additive only.

-- AlterTable
ALTER TABLE "AssistantMessages" ADD COLUMN "bookingIds" INTEGER[],
ADD COLUMN "needsHuman" BOOLEAN,
ADD COLUMN "helpful" BOOLEAN;

-- CreateTable
CREATE TABLE "SupportTicketInsights" (
    "ticketId" INTEGER NOT NULL,
    "summary" TEXT,
    "nextStep" VARCHAR(500),
    "sentiment" VARCHAR(16),
    "language" VARCHAR(40),
    "suggestedCategory" VARCHAR(64),
    "suggestedPriority" VARCHAR(16),
    "changes" VARCHAR(80)[],
    "messageCount" INTEGER NOT NULL DEFAULT 0,
    "slaAlertedAt" TIMESTAMPTZ(6),
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "SupportTicketInsights_pkey" PRIMARY KEY ("ticketId")
);

-- CreateTable
CREATE TABLE "SupportSavedReplies" (
    "id" VARCHAR(40) NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "body" TEXT NOT NULL,
    "updatedById" INTEGER,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "SupportSavedReplies_pkey" PRIMARY KEY ("id")
);

-- AddForeignKey
ALTER TABLE "SupportTicketInsights" ADD CONSTRAINT "SupportTicketInsights_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "SupportTickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
