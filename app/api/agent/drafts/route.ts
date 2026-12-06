import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { agentWorkspace, jsonError } from "@/lib/comment-agent/http";
import { sortByValue } from "@/lib/comment-agent/priority";
import { queueEstimates } from "@/lib/comment-agent/pacing";
import { CommentAgentDraftStatus, type Prisma } from "@/app/generated/prisma/client";

export const dynamic = "force-dynamic";

const STATUSES = Object.values(CommentAgentDraftStatus) as string[];
/** Most drafts read to sort by value (no cursor in that order). */
const VALUE_ORDER_WINDOW = 500;

/**
 * Comment agent drafts, newest first.
 *   ?status=AWAITING_REVIEW (default) | <status> | all
 *   ?auto=1       only sent without review
 *   ?eligible=1   only what the judge would send alone
 *   ?queue=1      only approved drafts waiting in the paced queue
 *   ?source=webhook|backfill
 *   ?order=value  "mais valiosos primeiro" (no cursor)
 * Queued drafts carry queue { estimatedSendAt, directExpiresFirst, paused }.
 */
export async function GET(request: Request) {
  const workspace = await agentWorkspace(request, "campaigns:read");
  if (workspace instanceof Response) return workspace;

  const params = new URL(request.url).searchParams;
  const flag = (name: string) => params.get(name) === "1" || params.get(name) === "true";
  const onlyQueue = flag("queue");
  const status = onlyQueue ? "SENDING" : (params.get("status") ?? "AWAITING_REVIEW").toUpperCase();
  if (status !== "ALL" && !STATUSES.includes(status)) return jsonError(`Invalid status. Use one of: ${STATUSES.join(", ")}, all`, 400);
  const source = params.get("source");
  if (source && source !== "webhook" && source !== "backfill") return jsonError("Invalid source. Use webhook or backfill", 400);
  const byValue = params.get("order") === "value";
  const limit = Math.min(100, Math.max(1, Number.parseInt(params.get("limit") ?? "50", 10) || 50));
  const cursor = byValue ? null : params.get("cursor");

  const where: Prisma.CommentAgentDraftWhereInput = {
    workspaceId: workspace.workspaceId,
    ...(status === "ALL" ? {} : { status: status as CommentAgentDraftStatus }),
    ...(flag("auto") ? { autoApproved: true } : {}),
    ...(flag("eligible") ? { autoEligible: true } : {}),
    ...(onlyQueue ? { dispatchedAt: null } : {}),
    ...(source ? { source } : {}),
  };
  const found = await prisma.commentAgentDraft.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: byValue ? VALUE_ORDER_WINDOW : limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    include: { instagramAccount: { select: { username: true } } },
  });
  const ordered = byValue ? sortByValue(found) : found;
  const page = ordered.slice(0, limit);

  // When each queued draft should go out.
  const queuedAccounts = [...new Set(page.filter((d) => d.status === "SENDING" && !d.dispatchedAt).map((d) => d.instagramAccountId))];
  const estimates = new Map<string, { estimatedSendAt: string | null; directExpiresFirst: boolean; paused: boolean }>();
  for (const accountId of queuedAccounts) {
    for (const [id, e] of await queueEstimates(accountId)) {
      estimates.set(id, { estimatedSendAt: e.estimatedSendAt || null, directExpiresFirst: e.directExpiresFirst, paused: e.paused });
    }
  }

  return NextResponse.json(
    {
      success: true,
      data: {
        drafts: page.map(({ instagramAccount, ...d }) => ({
          ...d,
          username: instagramAccount.username,
          queue: estimates.get(d.id) ?? null,
        })),
        nextCursor: !byValue && found.length > limit ? page[page.length - 1].id : null,
      },
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
