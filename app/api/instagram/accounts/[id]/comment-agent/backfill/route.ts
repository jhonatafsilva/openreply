import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { agentWorkspace, jsonError } from "@/lib/comment-agent/http";
import { backfillAccount, BackfillRefused } from "@/lib/comment-agent/backfill";

type RouteProps = { params: Promise<{ id: string }> };

export const maxDuration = 300;

const bodySchema = z.object({ confirm: z.boolean().optional() }).strict();

/**
 * "Varrer agora": one sweep of old comments without a reply. Needs the
 * "Percorrer comentários sem resposta" switch on, or { confirm: true }.
 */
export async function POST(request: Request, { params }: RouteProps) {
  const workspace = await agentWorkspace(request, "campaigns:write");
  if (workspace instanceof Response) return workspace;
  const { id } = await params;

  const raw = await request.text();
  let body: unknown = {};
  if (raw.trim()) {
    try {
      body = JSON.parse(raw);
    } catch {
      return jsonError("Invalid JSON", 400);
    }
  }
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) return jsonError("Invalid input: only { confirm?: boolean }", 400);

  const account = await prisma.instagramAccount.findFirst({
    where: { id, workspaceId: workspace.workspaceId },
    select: { id: true, username: true, commentAgentBackfillEnabled: true },
  });
  if (!account) return jsonError("Instagram account not found", 404);
  if (!account.commentAgentBackfillEnabled && !parsed.data.confirm) {
    return jsonError(
      `"Percorrer comentários sem resposta" está desligado para @${account.username}. Ligue o interruptor ou confirme a varredura única.`,
      409
    );
  }

  try {
    const result = await backfillAccount(account.id);
    return NextResponse.json({ success: true, data: result }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof BackfillRefused) return jsonError(error.message, error.status);
    throw error;
  }
}
