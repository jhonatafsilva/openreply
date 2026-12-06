import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { Prisma } from "@/app/generated/prisma/client";
import { agentWorkspace, jsonError } from "@/lib/comment-agent/http";
import { queueAgentRetry } from "@/lib/comment-agent/drafts";

type RouteProps = { params: Promise<{ id: string }> };

/** Fields of the agent's decision, cleared before asking it again. */
const CLEARED_DECISION = {
  action: null,
  publicReply: null,
  privateMessage: null,
  category: null,
  confidence: null,
  reason: null,
  sources: Prisma.DbNull,
  error: null,
  decidedAt: null,
  autoEligible: false,
};

/**
 * Asks the agent again or recovers a failure:
 * - AWAITING_REVIEW ("Gerar de novo"): clears the decision and asks the agent
 *   again; the new decision follows the same auto-send rules.
 * - FAILED in the agent call: asks the agent again.
 * - FAILED in an approved send: back to review, texts kept.
 */
export async function POST(request: Request, { params }: RouteProps) {
  const workspace = await agentWorkspace(request, "campaigns:write");
  if (workspace instanceof Response) return workspace;
  const { id } = await params;
  const draft = await prisma.commentAgentDraft.findFirst({
    where: { id, workspaceId: workspace.workspaceId },
    include: { instagramAccount: { select: { instagramId: true } } },
  });
  if (!draft) return jsonError("Draft not found", 404);
  if (draft.status !== "FAILED" && draft.status !== "AWAITING_REVIEW") {
    return jsonError(`Draft is ${draft.status}; only FAILED or AWAITING_REVIEW drafts can be retried`, 409);
  }

  const sendFailed = draft.status === "FAILED" && Boolean(draft.reviewedAt && draft.decidedAt);
  const next = sendFailed ? "AWAITING_REVIEW" : "PENDING";
  const data = sendFailed
    ? { status: next }
    : draft.status === "AWAITING_REVIEW"
      ? { status: next, ...CLEARED_DECISION }
      : { status: next, error: null };
  const claimed = await prisma.commentAgentDraft.updateMany({
    where: { id: draft.id, status: draft.status },
    data: data as Prisma.CommentAgentDraftUpdateManyMutationInput,
  });
  if (!claimed.count) return jsonError("Draft changed meanwhile; reload and try again", 409);
  if (!sendFailed) await queueAgentRetry(draft.id, draft.instagramAccount.instagramId);
  return NextResponse.json({ success: true, data: { id: draft.id, status: next } });
}
