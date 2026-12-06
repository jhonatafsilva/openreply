-- Additive only (jfs): sweep of old comments without a reply, paced sending
-- within sending hours and an hourly cap, and the private-reply deadline.
ALTER TABLE "InstagramAccount" ADD COLUMN "commentAgentBackfillEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "InstagramAccount" ADD COLUMN "commentAgentBackfillNextAt" TIMESTAMP(3);
ALTER TABLE "InstagramAccount" ADD COLUMN "commentAgentSendFrom" TEXT NOT NULL DEFAULT '08:00';
ALTER TABLE "InstagramAccount" ADD COLUMN "commentAgentSendUntil" TEXT NOT NULL DEFAULT '21:00';
ALTER TABLE "InstagramAccount" ADD COLUMN "commentAgentTimezone" TEXT NOT NULL DEFAULT 'America/Sao_Paulo';
ALTER TABLE "InstagramAccount" ADD COLUMN "commentAgentMaxPerHour" INTEGER NOT NULL DEFAULT 15;

ALTER TABLE "CommentAgentDraft" ADD COLUMN "commentCreatedAt" TIMESTAMP(3);
ALTER TABLE "CommentAgentDraft" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'webhook';
ALTER TABLE "CommentAgentDraft" ADD COLUMN "dispatchedAt" TIMESTAMP(3);
ALTER TABLE "CommentAgentDraft" ADD COLUMN "directSkippedReason" TEXT;
CREATE INDEX "CommentAgentDraft_instagramAccountId_dispatchedAt_idx" ON "CommentAgentDraft"("instagramAccountId", "dispatchedAt");
