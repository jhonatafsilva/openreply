import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { agentWorkspace, jsonError } from "@/lib/comment-agent/http";
import { queueAgentRetry } from "@/lib/comment-agent/drafts";

type RouteProps = { params: Promise<{ id: string }> };

/**
 * Retries a FAILED draft. When the agent call failed, asks the agent again.
 * When an approved send failed, the draft goes back to review with its texts.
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
  if (draft.status !== "FAILED") return jsonError(`Draft is ${draft.status}; only FAILED drafts can be retried`, 409);

  const sendFailed = Boolean(draft.reviewedAt && draft.decidedAt);
  const next = sendFailed ? "AWAITING_REVIEW" : "PENDING";
  const claimed = await prisma.commentAgentDraft.updateMany({
    where: { id: draft.id, status: "FAILED" },
    data: { status: next, ...(sendFailed ? {} : { error: null }) },
  });
  if (!claimed.count) return jsonError("Draft changed meanwhile; reload and try again", 409);
  if (!sendFailed) await queueAgentRetry(draft.id, draft.instagramAccount.instagramId);
  return NextResponse.json({ success: true, data: { id: draft.id, status: next } });
}
