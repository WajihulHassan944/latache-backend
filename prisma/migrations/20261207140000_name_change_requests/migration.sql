-- Approved Taskers' name changes wait for admin approval (client doc Dec 07).
-- CreateTable
CREATE TABLE "NameChangeRequests" (
    "id" VARCHAR(40) NOT NULL,
    "userId" INTEGER NOT NULL,
    "oldFirstName" VARCHAR(255) NOT NULL,
    "oldLastName" VARCHAR(255) NOT NULL,
    "newFirstName" VARCHAR(255) NOT NULL,
    "newLastName" VARCHAR(255) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'pending',
    "reviewedById" INTEGER,
    "reviewedAt" TIMESTAMPTZ(6),
    "reviewNote" VARCHAR(1000),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NameChangeRequests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "name_change_requests_status_created_idx" ON "NameChangeRequests"("status", "createdAt");

-- CreateIndex
CREATE INDEX "name_change_requests_user_created_idx" ON "NameChangeRequests"("userId", "createdAt");

-- AddForeignKey
ALTER TABLE "NameChangeRequests" ADD CONSTRAINT "NameChangeRequests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
