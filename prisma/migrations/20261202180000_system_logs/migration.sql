-- CreateTable
CREATE TABLE "SystemLogs" (
    "id" VARCHAR(40) NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "level" VARCHAR(8) NOT NULL,
    "category" VARCHAR(24) NOT NULL,
    "event" VARCHAR(64) NOT NULL,
    "message" VARCHAR(1000) NOT NULL,
    "email" VARCHAR(254),
    "userId" INTEGER,
    "requestId" VARCHAR(64),
    "method" VARCHAR(8),
    "path" VARCHAR(300),
    "statusCode" INTEGER,
    "context" JSONB,

    CONSTRAINT "SystemLogs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "system_logs_created_idx" ON "SystemLogs"("createdAt" DESC);

-- CreateIndex
CREATE INDEX "system_logs_email_idx" ON "SystemLogs"("email", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "system_logs_category_idx" ON "SystemLogs"("category", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "system_logs_level_idx" ON "SystemLogs"("level", "createdAt" DESC);
