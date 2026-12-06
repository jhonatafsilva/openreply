import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { agentWorkspace, jsonError } from "@/lib/comment-agent/http";
import {
  COMMENT_AGENT_ACCOUNT_SELECT,
  effectiveCommentAgent,
  envRouteFor,
  isValidAgentUrl,
  sendWindowOf,
} from "@/lib/comment-agent/config";
import { isValidHHMM, isValidTimezone, isWithinWindow, MAX_PER_HOUR_LIMIT } from "@/lib/comment-agent/schedule";
import { kickPacer } from "@/lib/comment-agent/pacing";
import { queueBackfill } from "@/lib/comment-agent/backfill";

type RouteProps = { params: Promise<{ id: string }> };

const hhmm = z.string().trim().refine(isValidHHMM, "use HH:MM");
const bodySchema = z
  .object({
    enabled: z.boolean().optional(),
    autoSend: z.boolean().optional(),
    backfill: z.boolean().optional(),
    // "" or null clears it (the env route, if any, applies again).
    url: z.union([z.string().trim().max(2000), z.null()]).optional(),
    sendFrom: hhmm.optional(),
    sendUntil: hhmm.optional(),
    timezone: z.string().trim().min(1).max(80).refine(isValidTimezone, "unknown timezone").optional(),
    maxPerHour: z.number().int().min(1).max(MAX_PER_HOUR_LIMIT).optional(),
  })
  .strict();

function agentView<T extends Parameters<typeof effectiveCommentAgent>[0]>(account: T) {
  return { ...account, commentAgent: { ...effectiveCommentAgent(account), envUrl: envRouteFor(account.username) } };
}

/**
 * Comment agent settings of one Instagram account (Settings › Agente de
 * comentários). Owners/admins, or a service key with campaigns:write. The
 * first change stops the env from deciding for this account; it starts from
 * what applied until then.
 */
export async function PATCH(request: Request, { params }: RouteProps) {
  const workspace = await agentWorkspace(request, "campaigns:write");
  if (workspace instanceof Response) return workspace;
  const { id } = await params;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError("Invalid JSON", 400);
  }
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return jsonError(
      `Invalid input: ${parsed.error.issues.map((i) => `${i.path.join(".") || "body"} ${i.message}`).join("; ")}. Fields: enabled, autoSend, backfill (booleans), url (https), sendFrom/sendUntil (HH:MM), timezone (IANA), maxPerHour (1-${MAX_PER_HOUR_LIMIT}).`,
      400
    );
  }
  const { enabled, autoSend, backfill, url, sendFrom, sendUntil, timezone, maxPerHour } = parsed.data;
  if (url && !isValidAgentUrl(url)) return jsonError("url must be an https:// address", 400);

  const account = await prisma.instagramAccount.findFirst({
    where: { id, workspaceId: workspace.workspaceId },
    select: COMMENT_AGENT_ACCOUNT_SELECT,
  });
  if (!account) return jsonError("Instagram account not found", 404);

  // First touch: start from what the env applied, so changing only the URL
  // does not switch an env-enabled account off.
  const current = effectiveCommentAgent(account);
  const firstTouch = !account.commentAgentConfiguredAt;
  const backfillTurnedOn = backfill === true && !account.commentAgentBackfillEnabled;
  const updated = await prisma.instagramAccount.update({
    where: { id: account.id },
    data: {
      commentAgentEnabled: enabled ?? (firstTouch ? current.enabled || account.commentAgentEnabled : account.commentAgentEnabled),
      commentAgentAutoSend: autoSend ?? (firstTouch ? current.autoSend || account.commentAgentAutoSend : account.commentAgentAutoSend),
      ...(url !== undefined ? { commentAgentUrl: url || null } : {}),
      ...(backfill !== undefined ? { commentAgentBackfillEnabled: backfill } : {}),
      // Switched on: the next worker poll sweeps (inside the sending hours).
      ...(backfillTurnedOn ? { commentAgentBackfillNextAt: new Date() } : {}),
      ...(sendFrom !== undefined ? { commentAgentSendFrom: sendFrom } : {}),
      ...(sendUntil !== undefined ? { commentAgentSendUntil: sendUntil } : {}),
      ...(timezone !== undefined ? { commentAgentTimezone: timezone } : {}),
      ...(maxPerHour !== undefined ? { commentAgentMaxPerHour: maxPerHour } : {}),
      commentAgentConfiguredAt: new Date(),
    },
    select: COMMENT_AGENT_ACCOUNT_SELECT,
  });

  const effective = effectiveCommentAgent(updated);
  // "Ao ligar": sweep right away when inside the sending hours.
  if (backfillTurnedOn && effective.backfill && isWithinWindow(new Date(), sendWindowOf(updated))) {
    await prisma.instagramAccount.update({
      where: { id: updated.id },
      data: { commentAgentBackfillNextAt: new Date(Date.now() + 60 * 60_000 + Math.floor(Math.random() * 10 * 60_000)) },
    });
    await queueBackfill(updated.id, updated.instagramId);
  }
  // Queued drafts may move now (switch back on, new hours or cap).
  await kickPacer(updated.id, updated.instagramId);

  return NextResponse.json({ success: true, data: agentView(updated) });
}
