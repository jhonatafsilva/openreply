-- Additive only (jfs): comment agent switches per Instagram account, set in Settings.
-- Data note: accounts listed in COMMENT_AGENT_ROUTES cannot be read here (env).
-- commentAgentConfiguredAt stays NULL, which keeps the env in charge until
-- someone changes the switch in Settings.
ALTER TABLE "InstagramAccount" ADD COLUMN "commentAgentEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "InstagramAccount" ADD COLUMN "commentAgentAutoSend" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "InstagramAccount" ADD COLUMN "commentAgentUrl" TEXT;
ALTER TABLE "InstagramAccount" ADD COLUMN "commentAgentConfiguredAt" TIMESTAMP(3);
