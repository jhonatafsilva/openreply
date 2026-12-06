import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { agentWorkspace, jsonError } from "@/lib/comment-agent/http";
import { CommentAgentDraftStatus } from "@/app/generated/prisma/client";

export const dynamic = "force-dynamic";

const STATUSES = Object.values(CommentAgentDraftStatus) as string[];

/** Comment agent drafts, newest first. ?status=AWAITING_REVIEW (default) | <status> | all; ?auto=1 only auto-sent; ?eligible=1 only what the judge would auto-send. */
export async function GET(request: Request) {
  const workspace = await agentWorkspace(request, "campaigns:read");
  if (workspace instanceof Response) return workspace;

  const params = new URL(request.url).searchParams;
  const status = (params.get("status") ?? "AWAITING_REVIEW").toUpperCase();
  if (status !== "ALL" && !STATUSES.includes(status)) return jsonError(`Invalid status. Use one of: ${STATUSES.join(", ")}, all`, 400);
  const limit = Math.min(100, Math.max(1, Number.parseInt(params.get("limit") ?? "50", 10) || 50));
  const cursor = params.get("cursor");
  const flag = (name: string) => params.get(name) === "1" || params.get(name) === "true";
  const onlyAuto = flag("auto");
  const onlyEligible = flag("eligible");

  const drafts = await prisma.commentAgentDraft.findMany({
    where: {
      workspaceId: workspace.workspaceId,
      ...(status === "ALL" ? {} : { status: status as CommentAgentDraftStatus }),
      ...(onlyAuto ? { autoApproved: true } : {}),
      ...(onlyEligible ? { autoEligible: true } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    include: { instagramAccount: { select: { username: true } } },
  });
  const page = drafts.slice(0, limit);
  return NextResponse.json(
    {
      success: true,
      data: {
        drafts: page.map(({ instagramAccount, ...d }) => ({ ...d, username: instagramAccount.username })),
        nextCursor: drafts.length > limit ? page[page.length - 1].id : null,
      },
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
