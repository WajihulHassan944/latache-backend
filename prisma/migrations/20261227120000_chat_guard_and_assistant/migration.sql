-- Chat guard (contact sharing) events, and the support assistant.
-- Additive only: no existing table is changed.

-- CreateTable
CREATE TABLE "ChatGuardEvents" (
    "id" VARCHAR(40) NOT NULL,
    "userId" INTEGER NOT NULL,
    "userRole" VARCHAR(16) NOT NULL,
    "conversationId" VARCHAR(40) NOT NULL,
    "action" VARCHAR(16) NOT NULL,
    "source" VARCHAR(16) NOT NULL,
    "categories" VARCHAR(32)[],
    "excerpt" VARCHAR(500) NOT NULL,
    "reviewedAt" TIMESTAMPTZ(6),
    "reviewedById" INTEGER,
    "upheld" BOOLEAN,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChatGuardEvents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AssistantArticles" (
    "id" VARCHAR(40) NOT NULL,
    "title" VARCHAR(255) NOT NULL,
    "body" TEXT NOT NULL,
    "audience" VARCHAR(16) NOT NULL DEFAULT 'all',
    "isPublished" BOOLEAN NOT NULL DEFAULT false,
    "updatedById" INTEGER,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "AssistantArticles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AssistantChunks" (
    "id" VARCHAR(40) NOT NULL,
    "articleId" VARCHAR(40) NOT NULL,
    "position" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "embedding" DOUBLE PRECISION[],
    "embeddingModel" VARCHAR(120),

    CONSTRAINT "AssistantChunks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AssistantSessions" (
    "id" VARCHAR(40) NOT NULL,
    "userId" INTEGER NOT NULL,
    "userRole" VARCHAR(16) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'active',
    "ticketId" INTEGER,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "AssistantSessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AssistantMessages" (
    "id" VARCHAR(40) NOT NULL,
    "sessionId" VARCHAR(40) NOT NULL,
    "role" VARCHAR(16) NOT NULL,
    "content" TEXT NOT NULL,
    "articleIds" VARCHAR(40)[],
    "latencyMs" INTEGER,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AssistantMessages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "chat_guard_events_user_created_idx" ON "ChatGuardEvents"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "chat_guard_events_review_created_idx" ON "ChatGuardEvents"("reviewedAt", "createdAt");

-- CreateIndex
CREATE INDEX "assistant_articles_published_idx" ON "AssistantArticles"("isPublished", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "assistant_chunks_article_position_key" ON "AssistantChunks"("articleId", "position");

-- CreateIndex
CREATE INDEX "assistant_sessions_user_updated_idx" ON "AssistantSessions"("userId", "userRole", "updatedAt");

-- CreateIndex
CREATE INDEX "assistant_messages_session_created_idx" ON "AssistantMessages"("sessionId", "createdAt");

-- AddForeignKey
ALTER TABLE "ChatGuardEvents" ADD CONSTRAINT "ChatGuardEvents_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantChunks" ADD CONSTRAINT "AssistantChunks_articleId_fkey" FOREIGN KEY ("articleId") REFERENCES "AssistantArticles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantSessions" ADD CONSTRAINT "AssistantSessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantMessages" ADD CONSTRAINT "AssistantMessages_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AssistantSessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE "AssistantUsage" (
    "month" VARCHAR(7) NOT NULL,
    "requests" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" BIGINT NOT NULL DEFAULT 0,
    "outputTokens" BIGINT NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "AssistantUsage_pkey" PRIMARY KEY ("month")
);
