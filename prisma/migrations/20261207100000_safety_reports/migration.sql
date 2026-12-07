-- "Report a safety issue" (SOS) reports filed by customers and Taskers during a job.
-- CreateTable
CREATE TABLE "SafetyReports" (
    "id" VARCHAR(40) NOT NULL,
    "reference" VARCHAR(24) NOT NULL,
    "bookingId" INTEGER NOT NULL,
    "reporterId" INTEGER NOT NULL,
    "reporterRole" VARCHAR(16) NOT NULL,
    "category" VARCHAR(32) NOT NULL,
    "message" VARCHAR(2000),
    "locationLat" DECIMAL(9,6),
    "locationLng" DECIMAL(9,6),
    "bookingStatus" VARCHAR(64) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'open',
    "adminNote" VARCHAR(2000),
    "acknowledgedAt" TIMESTAMPTZ(6),
    "acknowledgedById" INTEGER,
    "resolvedAt" TIMESTAMPTZ(6),
    "resolvedById" INTEGER,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "SafetyReports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "safety_reports_reference_key" ON "SafetyReports"("reference");

-- CreateIndex
CREATE INDEX "safety_reports_status_created_idx" ON "SafetyReports"("status", "createdAt");

-- CreateIndex
CREATE INDEX "safety_reports_booking_created_idx" ON "SafetyReports"("bookingId", "createdAt");

-- AddForeignKey
ALTER TABLE "SafetyReports" ADD CONSTRAINT "SafetyReports_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SafetyReports" ADD CONSTRAINT "SafetyReports_reporterId_fkey" FOREIGN KEY ("reporterId") REFERENCES "Users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Safety permissions: whoever already handles support cases or booking operations
-- gets safety.read + safety.manage so no report goes unseen. Super admin has
-- every permission implicitly.
UPDATE "RbacRoles"
SET "permissions" = array_append("permissions", 'safety.read')
WHERE ('support.manage' = ANY("permissions") OR 'bookings.manage' = ANY("permissions"))
  AND NOT ('safety.read' = ANY("permissions"));
UPDATE "RbacRoles"
SET "permissions" = array_append("permissions", 'safety.manage')
WHERE ('support.manage' = ANY("permissions") OR 'bookings.manage' = ANY("permissions"))
  AND NOT ('safety.manage' = ANY("permissions"));

UPDATE "Users"
SET "permissions" = array_append("permissions", 'safety.read')
WHERE "role" = 'admin' AND "deletedAt" IS NULL
  AND ('support.manage' = ANY("permissions") OR 'bookings.manage' = ANY("permissions"))
  AND NOT ('safety.read' = ANY("permissions"));
UPDATE "Users"
SET "permissions" = array_append("permissions", 'safety.manage')
WHERE "role" = 'admin' AND "deletedAt" IS NULL
  AND ('support.manage' = ANY("permissions") OR 'bookings.manage' = ANY("permissions"))
  AND NOT ('safety.manage' = ANY("permissions"));
