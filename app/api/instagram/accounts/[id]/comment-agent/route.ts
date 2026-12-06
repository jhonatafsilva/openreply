import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { agentWorkspace, jsonError } from "@/lib/comment-agent/http";
import { effectiveCommentAgent, envRouteFor, isValidAgentUrl } from "@/lib/comment-agent/config";

type RouteProps = { params: Promise<{ id: string }> };

const bodySchema = z
  .object({
    enabled: z.boolean().optional(),
    autoSend: z.boolean().optional(),
    // "" or null clears it (the env route, if any, applies again).
    url: z.union([z.string().trim().max(2000), z.null()]).optional(),
  })
  .strict();

const settingsSelect = {
  id: true,
  username: true,
  commentAgentEnabled: true,
  commentAgentAutoSend: true,
  commentAgentUrl: true,
  commentAgentConfiguredAt: true,
} as const;

/**
 * Comment agent switches of one Instagram account (Settings). Owners/admins,
 * or a service key with campaigns:write. The first change stops the env from
 * deciding for this account; it starts from what applied until then.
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
  if (!parsed.success) return jsonError("Invalid input: enabled, autoSend (booleans) and url (https) are optional", 400);
  const { enabled, autoSend, url } = parsed.data;
  if (url && !isValidAgentUrl(url)) return jsonError("url must be an https:// address", 400);

  const account = await prisma.instagramAccount.findFirst({
    where: { id, workspaceId: workspace.workspaceId },
    select: settingsSelect,
  });
  if (!account) return jsonError("Instagram account not found", 404);

  // First touch: start from what the env applied, so changing only the URL
  // does not switch an env-enabled account off.
  const current = effectiveCommentAgent(account);
  const firstTouch = !account.commentAgentConfiguredAt;
  const updated = await prisma.instagramAccount.update({
    where: { id: account.id },
    data: {
      commentAgentEnabled: enabled ?? (firstTouch ? current.enabled || account.commentAgentEnabled : account.commentAgentEnabled),
      commentAgentAutoSend: autoSend ?? (firstTouch ? current.autoSend || account.commentAgentAutoSend : account.commentAgentAutoSend),
      ...(url !== undefined ? { commentAgentUrl: url || null } : {}),
      commentAgentConfiguredAt: new Date(),
    },
    select: settingsSelect,
  });

  return NextResponse.json({
    success: true,
    data: { ...updated, commentAgent: { ...effectiveCommentAgent(updated), envUrl: envRouteFor(updated.username) } },
  });
}
