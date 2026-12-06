import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { agentWorkspace, jsonError } from "@/lib/comment-agent/http";
import { kickPacer } from "@/lib/comment-agent/pacing";
import { announcesDirect } from "@/lib/comment-agent/contract";

type RouteProps = { params: Promise<{ id: string }> };

const text = z.string().trim().min(1).max(2000);
const approveSchema = z
  .object({
    publicReply: text.nullish(),
    privateMessage: text.nullish(),
    action: z.enum(["responder", "responder_e_direct", "ocultar"]).optional(),
  })
  .strict();

/** Approves a draft (optionally editing it) and queues the send. */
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
  const parsed = approveSchema.safeParse(body);
  if (!parsed.success) return jsonError("Invalid input: publicReply, privateMessage and action (responder | responder_e_direct | ocultar) are optional", 400);

  const draft = await prisma.commentAgentDraft.findFirst({
    where: { id, workspaceId: workspace.workspaceId },
    include: { instagramAccount: { select: { instagramId: true } } },
  });
  if (!draft) return jsonError("Draft not found", 404);
  if (draft.status !== "AWAITING_REVIEW" && !(draft.status === "FAILED" && draft.decidedAt)) {
    return jsonError(`Draft is ${draft.status}; only AWAITING_REVIEW (or a FAILED send) can be approved`, 409);
  }

  const edits = parsed.data;
  const publicReply = edits.publicReply !== undefined ? edits.publicReply : draft.publicReply;
  const privateMessage = edits.privateMessage !== undefined ? edits.privateMessage : draft.privateMessage;
  // "chamar_humano" approved by a person is a plain reply.
  const action = edits.action ?? (draft.action === "chamar_humano" || !draft.action ? (privateMessage ? "responder_e_direct" : "responder") : draft.action);
  if (action === "ignorar") return jsonError("An ignored draft has nothing to send; discard it instead", 409);
  if (action !== "ocultar" && !publicReply && !privateMessage) return jsonError("Nothing to send: add publicReply or privateMessage", 400);
  if (action === "responder_e_direct" && !privateMessage) return jsonError("responder_e_direct needs privateMessage", 400);
  // Never promise a direct that will not be sent.
  if (action === "responder" && announcesDirect(publicReply)) {
    return jsonError("A resposta pública diz que mandou mensagem no direct, mas não há direct para enviar. Escreva o direct ou tire a menção da resposta.", 400);
  }

  const claimed = await prisma.commentAgentDraft.updateMany({
    where: { id: draft.id, status: draft.status },
    // Waits in the paced queue (sending hours, hourly cap, sweep spacing).
    data: { status: "SENDING", action, publicReply, privateMessage, reviewedAt: new Date(), error: null, dispatchedAt: null },
  });
  if (!claimed.count) return jsonError("Draft changed meanwhile; reload and try again", 409);
  await kickPacer(draft.instagramAccountId, draft.instagramAccount.instagramId);
  return NextResponse.json({ success: true, data: { id: draft.id, status: "SENDING", action, publicReply, privateMessage } });
}
