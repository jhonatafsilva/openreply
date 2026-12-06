-- Additive only: marks comment agent drafts sent without human review (jfs).
ALTER TABLE "CommentAgentDraft" ADD COLUMN "autoApproved" BOOLEAN NOT NULL DEFAULT false;
