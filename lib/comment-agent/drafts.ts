import type { Job } from "bullmq";
import { prisma } from "@/lib/db/client";
import {
  AGENT_COMMENT_JOB_NAME,
  AGENT_SEND_JOB_NAME,
  getDMQueue,
  getRedisConnection,
  type AgentCommentJob,
  type AgentSendJob,
  type ProcessCommentJob,
} from "@/lib/queue/client";
import {
  createInstagramContext,
  getUserMedia,
  hasInstagramCredentials,
  hideComment,
  sendCommentReply,
  sendPrivateReply,
  type ProviderAccount,
} from "@/lib/instagram/provider";
import { COMMENT_AGENT_ACCOUNT_SELECT, commentAgentSecret, effectiveCommentAgent } from "./config";
import { directDeadline } from "./priority";
import { kickPacer } from "./pacing";
import { decisionToDraft, parseAgentDecision, shouldAutoSend, type AgentRequest } from "./contract";

// The agent may run a judge and a rewrite (~100 s). The BullMQ lock is renewed
// every 15 s while the job runs (default lockDuration 30 s, renewal on), so a
// long call does not stall the job.
const AGENT_TIMEOUT_MS = 120_000;
const POST_CACHE_SECONDS = 600;
const POST_MISS_CACHE_SECONDS = 300;

type PostInfo = { caption: string | null; permalink: string | null };

function errorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 500);
}

function isUniqueViolation(error: unknown) {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "P2002";
}

/**
 * Called for a comment no campaign handled. When the account has an agent
 * route, creates the draft once per comment and queues the agent call.
 * Returns the new draft id, or null when the agent is off or the draft exists.
 */
export async function queueAgentDraft(data: ProcessCommentJob): Promise<string | null> {
  // Without the shared secret the agent is off everywhere: no database read,
  // the comment pipeline stays as it was.
  if (!commentAgentSecret()) return null;
  const account = await prisma.instagramAccount.findFirst({
    where: data.accountConnectionId
      ? { id: data.accountConnectionId }
      : { instagramId: data.instagramAccountId },
    select: { ...COMMENT_AGENT_ACCOUNT_SELECT, workspaceId: true },
  });
  if (!account || !effectiveCommentAgent(account).enabled) return null;

  let draftId: string;
  try {
    const draft = await prisma.commentAgentDraft.create({
      data: {
        workspaceId: account.workspaceId,
        instagramAccountId: account.id,
        commentId: data.commentId,
        mediaId: data.mediaId,
        parentCommentId: data.parentCommentId ?? null,
        commentText: data.commentText,
        commenterId: data.commenterId,
        commenterName: data.commenterName ?? null,
        // A webhook comment was just written; Instagram sends no timestamp.
        commentCreatedAt: new Date(),
        source: "webhook",
      },
      select: { id: true },
    });
    draftId = draft.id;
  } catch (error) {
    // The same comment again (webhook retry, polling sweep): already drafted.
    if (isUniqueViolation(error)) return null;
    throw error;
  }

  await getDMQueue().add(
    AGENT_COMMENT_JOB_NAME,
    { instagramAccountId: data.instagramAccountId, draftId },
    { jobId: `agent_${draftId}` }
  );
  return draftId;
}

/** Caption and permalink of a post, cached briefly in Redis. Never throws. */
async function getPostInfo(
  account: ProviderAccount & { id: string },
  mediaId: string
): Promise<PostInfo> {
  const key = (id: string) => `comment-agent:post:${account.id}:${id}`;
  let redis: ReturnType<typeof getRedisConnection> | null = null;
  try {
    redis = getRedisConnection();
    const cached = await redis.get(key(mediaId));
    if (cached) return JSON.parse(cached) as PostInfo;
  } catch {
    redis = null;
  }

  let found: PostInfo = { caption: null, permalink: null };
  try {
    if (hasInstagramCredentials(account)) {
      const context = await createInstagramContext(account);
      const media = await getUserMedia({ context, limit: 50 });
      for (const m of media) {
        const info: PostInfo = { caption: m.caption ?? null, permalink: m.permalink ?? null };
        if (m.id === mediaId) found = info;
        await redis?.set(key(m.id), JSON.stringify(info), "EX", POST_CACHE_SECONDS).catch(() => {});
      }
    }
  } catch (error) {
    console.warn("[Comment agent] Could not read the post:", errorMessage(error));
  }
  if (!found.caption && !found.permalink) {
    await redis?.set(key(mediaId), JSON.stringify(found), "EX", POST_MISS_CACHE_SECONDS).catch(() => {});
  }
  return found;
}

/** Job "agent-comment": asks the agent and stores its decision. */
export async function processAgentComment(job: Job<AgentCommentJob>): Promise<void> {
  const draft = await prisma.commentAgentDraft.findUnique({
    where: { id: job.data.draftId },
    include: { instagramAccount: true },
  });
  if (!draft || (draft.status !== "PENDING" && draft.status !== "FAILED")) return;

  const account = draft.instagramAccount;
  const agent = effectiveCommentAgent(account);
  const secret = commentAgentSecret();
  if (!agent.enabled || !agent.url || !secret) {
    await prisma.commentAgentDraft.update({
      where: { id: draft.id },
      data: { status: "FAILED", error: `Agente desligado para @${account.username} (Configurações › Agente de comentários).` },
    });
    return;
  }
  const url = agent.url;

  const post =
    draft.postCaption || draft.postPermalink
      ? { caption: draft.postCaption, permalink: draft.postPermalink }
      : await getPostInfo(account, draft.mediaId);

  const body: AgentRequest = {
    comentario: {
      id: draft.commentId,
      texto: draft.commentText,
      autor: { id: draft.commenterId, nome: draft.commenterName },
      respostaA: draft.parentCommentId,
      criadoEm: (draft.commentCreatedAt ?? draft.createdAt).toISOString(),
    },
    post: { id: draft.mediaId, legenda: post.caption, link: post.permalink },
    conta: { id: account.id, username: account.username },
  };

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agente-segredo": secret },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(AGENT_TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`Agente respondeu ${response.status}: ${text.slice(0, 200)}`);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error("Agente respondeu algo que não é JSON.");
    }
    const decision = parseAgentDecision(json);
    // Auto-send: the agent's judge approved it and the account allows it
    // (Settings switch, or COMMENT_AGENT_AUTO_SEND). It goes out as if
    // approved, marked autoApproved.
    const auto = shouldAutoSend(decision, agent.autoSend);
    const now = new Date();
    await prisma.commentAgentDraft.update({
      where: { id: draft.id },
      data: {
        ...decisionToDraft(decision),
        autoEligible: decision.envioAutomatico === true,
        ...(auto ? { status: "SENDING" as const, autoApproved: true, reviewedAt: now } : {}),
        postCaption: post.caption,
        postPermalink: post.permalink,
        error: null,
        attempts: { increment: 1 },
        decidedAt: now,
      },
    });
    // Auto-sent drafts wait their turn in the paced queue like approved ones.
    if (auto) await kickPacer(account.id, account.instagramId);
  } catch (error) {
    await prisma.commentAgentDraft.update({
      where: { id: draft.id },
      data: {
        status: "FAILED",
        error: errorMessage(error),
        attempts: { increment: 1 },
        postCaption: post.caption,
        postPermalink: post.permalink,
      },
    });
    // BullMQ retries with the queue's backoff (3 attempts in total).
    throw error;
  }
}

/** Job "agent-send": delivers an approved draft. Never retried automatically. */
export async function processAgentSend(job: Job<AgentSendJob>): Promise<void> {
  const draft = await prisma.commentAgentDraft.findUnique({
    where: { id: job.data.draftId },
    include: { instagramAccount: true },
  });
  if (!draft || draft.status !== "SENDING") return;

  try {
    const account = draft.instagramAccount;
    if (!hasInstagramCredentials(account)) throw new Error("A conta do Instagram não tem conexão ativa.");
    const context = await createInstagramContext(account, `agent-send:${draft.id}`);

    if (draft.action === "ocultar") {
      if (!draft.hiddenAt) {
        await hideComment({ context, commentId: draft.commentId });
        await prisma.commentAgentDraft.update({ where: { id: draft.id }, data: { hiddenAt: new Date() } });
      }
    } else {
      if (!draft.publicReply && !draft.privateMessage) throw new Error("Nada para enviar: o rascunho está sem texto.");
      if (draft.publicReply && !draft.publicReplySentAt) {
        await sendCommentReply({ context, commentId: draft.commentId, message: draft.publicReply, postId: draft.mediaId });
        await prisma.commentAgentDraft.update({ where: { id: draft.id }, data: { publicReplySentAt: new Date() } });
      }
      const directExpired = directDeadline(draft) <= Date.now();
      if (draft.action === "responder_e_direct" && draft.privateMessage && !draft.privateReplySentAt && directExpired) {
        // Instagram refuses a private reply 7 days after the comment: only the
        // public reply goes out, and the skip is recorded instead of failing.
        await prisma.commentAgentDraft.update({
          where: { id: draft.id },
          data: { directSkippedReason: "Prazo de 7 dias do direct vencido: saiu só a resposta pública." },
        });
      }
      if (draft.action === "responder_e_direct" && draft.privateMessage && !draft.privateReplySentAt && !directExpired) {
        // Instagram allows one private reply per comment, campaigns included.
        const usedByCampaign = await prisma.dmLog.findFirst({
          where: { commentId: draft.commentId, status: "SENT" },
          select: { id: true },
        });
        if (usedByCampaign) throw new Error("Este comentário já recebeu o direct de uma campanha; o Instagram só permite um.");
        await sendPrivateReply({
          context,
          instagramAccountId: account.instagramId,
          commentId: draft.commentId,
          message: draft.privateMessage,
          postId: draft.mediaId,
        });
        await prisma.commentAgentDraft.update({ where: { id: draft.id }, data: { privateReplySentAt: new Date() } });
      }
    }

    await prisma.commentAgentDraft.update({
      where: { id: draft.id },
      data: { status: "SENT", sentAt: new Date(), error: null },
    });
  } catch (error) {
    await prisma.commentAgentDraft.update({
      where: { id: draft.id },
      data: { status: "FAILED", error: errorMessage(error) },
    });
  }
}

/** Queues the send of a draft already moved to SENDING. */
export async function queueAgentSend(draftId: string, instagramAccountId: string) {
  await getDMQueue().add(
    AGENT_SEND_JOB_NAME,
    { instagramAccountId, draftId },
    { jobId: `agent_send_${draftId}_${Date.now()}`, attempts: 1 }
  );
}

/** Queues a new agent call for a draft moved back to PENDING. */
export async function queueAgentRetry(draftId: string, instagramAccountId: string) {
  await getDMQueue().add(
    AGENT_COMMENT_JOB_NAME,
    { instagramAccountId, draftId },
    { jobId: `agent_${draftId}_${Date.now()}` }
  );
}
