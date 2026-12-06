import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { agentWorkspace, jsonError } from "@/lib/comment-agent/http";

type RouteProps = { params: Promise<{ id: string }> };

/** Discards a draft: nothing is sent. */
export async function POST(request: Request, { params }: RouteProps) {
  const workspace = await agentWorkspace(request, "campaigns:write");
  if (workspace instanceof Response) return workspace;
  const { id } = await params;
  const result = await prisma.commentAgentDraft.updateMany({
    where: { id, workspaceId: workspace.workspaceId, status: { in: ["PENDING", "AWAITING_REVIEW", "FAILED", "IGNORED"] } },
    data: { status: "DISCARDED", reviewedAt: new Date() },
  });
  if (!result.count) {
    const exists = await prisma.commentAgentDraft.findFirst({ where: { id, workspaceId: workspace.workspaceId }, select: { status: true } });
    return exists ? jsonError(`Draft is ${exists.status}; it can no longer be discarded`, 409) : jsonError("Draft not found", 404);
  }
  return NextResponse.json({ success: true, data: { id, status: "DISCARDED" } });
}
