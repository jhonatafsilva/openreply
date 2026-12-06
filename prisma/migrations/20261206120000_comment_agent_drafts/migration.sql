-- Additive only: comment agent drafts (jfs). No campaign or sending state changes.
CREATE TYPE "CommentAgentDraftStatus" AS ENUM ('PENDING', 'AWAITING_REVIEW', 'SENDING', 'SENT', 'DISCARDED', 'FAILED', 'IGNORED');

CREATE TABLE "CommentAgentDraft" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspaceId" TEXT NOT NULL,
  "instagramAccountId" TEXT NOT NULL,
  "commentId" TEXT NOT NULL,
  "mediaId" TEXT NOT NULL,
  "parentCommentId" TEXT,
  "commentText" TEXT NOT NULL,
  "commenterId" TEXT NOT NULL,
  "commenterName" TEXT,
  "postCaption" TEXT,
  "postPermalink" TEXT,
  "status" "CommentAgentDraftStatus" NOT NULL DEFAULT 'PENDING',
  "action" TEXT,
  "publicReply" TEXT,
  "privateMessage" TEXT,
  "category" TEXT,
  "confidence" DOUBLE PRECISION,
  "reason" TEXT,
  "sources" JSONB,
  "error" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "publicReplySentAt" TIMESTAMP(3),
  "privateReplySentAt" TIMESTAMP(3),
  "hiddenAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "decidedAt" TIMESTAMP(3),
  "reviewedAt" TIMESTAMP(3),
  "sentAt" TIMESTAMP(3),
  CONSTRAINT "CommentAgentDraft_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "CommentAgentDraft_instagramAccountId_fkey" FOREIGN KEY ("instagramAccountId") REFERENCES "InstagramAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CommentAgentDraft_instagramAccountId_commentId_key" ON "CommentAgentDraft"("instagramAccountId", "commentId");
CREATE INDEX "CommentAgentDraft_workspaceId_status_createdAt_idx" ON "CommentAgentDraft"("workspaceId", "status", "createdAt");
