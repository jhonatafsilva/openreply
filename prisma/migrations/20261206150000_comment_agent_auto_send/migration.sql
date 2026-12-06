-- Additive only (jfs): auto-send audit for comment agent drafts.
-- autoApproved: sent without human review. autoEligible: the agent's judge allowed it.
ALTER TABLE "CommentAgentDraft" ADD COLUMN "autoApproved" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "CommentAgentDraft" ADD COLUMN "autoEligible" BOOLEAN NOT NULL DEFAULT false;
