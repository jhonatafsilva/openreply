/**
 * "Percorrer comentários sem resposta" (jfs): sweep of old comments for the
 * comment agent.
 *
 * Looks at the account's recent posts (getUserMedia; the 25 most recent on
 * Zernio) and their comments, the same way the polling reconciler does
 * (sequential reads, stop on a rate limit), and drafts each comment that:
 *   - is not the account's own,
 *   - has no reply from the account yet,
 *   - has no draft yet (one per comment),
 *   - was not handled by a campaign (no SENT DmLog).
 * At most 200 drafts per sweep. Agent calls are spread out so the sweep never
 * fills the worker. The drafts follow the usual review / auto-send rules and
 * go out through the paced queue (lib/comment-agent/pacing.ts).
 */

import type { Job } from "bullmq";
import { prisma } from "@/lib/db/client";
import {
  AGENT_BACKFILL_JOB_NAME,
  AGENT_COMMENT_JOB_NAME,
  getDMQueue,
  type AgentBackfillJob,
} from "@/lib/queue/client";
import {
  createInstagramContext,
  getRecentMediaComments,
  getUserMedia,
  hasInstagramCredentials,
  MetaApiError,
  RateLimitError,
} from "@/lib/instagram/provider";
import { ZernioApiError } from "@/lib/zernio/client";
import { COMMENT_AGENT_ACCOUNT_SELECT, effectiveCommentAgent, sendWindowOf } from "./config";
import { isWithinWindow } from "./schedule";

export const BACKFILL_MAX_DRAFTS = 200;
const BACKFILL_POSTS = 25;
const LOOKBACK_DAYS = Number(process.env.COMMENT_AGENT_BACKFILL_LOOKBACK_DAYS ?? 30);
/** Spacing between agent calls of one sweep (200 drafts ≈ 50 minutes). */
const AGENT_CALL_SPACING_MS = 15_000;
/** Scheduled sweeps: about every hour, with random slack. */
const SWEEP_EVERY_MS = 60 * 60_000;
const SWEEP_SLACK_MS = 10 * 60_000;

export class BackfillRefused extends Error {
  constructor(message: string, public status = 409) {
    super(message);
  }
}

export type BackfillResult = {
  posts: number;
  commentsSeen: number;
  draftsCreated: number;
  skipped: { own: number; replied: number; drafted: number; campaign: number };
  limitReached: boolean;
  stoppedByRateLimit: boolean;
  errors: string[];
};

function isRateLimit(error: unknown): boolean {
  if (error instanceof RateLimitError) return true;
  if (error instanceof ZernioApiError) return error.code === 429;
  if (error instanceof MetaApiError) return [4, 17, 32, 368, 613].includes(error.code);
  return false;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 200);

/** One sweep of an account. Throws BackfillRefused when the agent is off. */
export async function backfillAccount(accountId: string, now = Date.now()): Promise<BackfillResult> {
  const account = await prisma.instagramAccount.findUnique({
    where: { id: accountId },
    select: {
      ...COMMENT_AGENT_ACCOUNT_SELECT,
      workspaceId: true,
      provider: true,
      metaLogin: true,
      zernioAccountId: true,
      accessToken: true,
    },
  });
  if (!account) throw new BackfillRefused("Conta do Instagram não encontrada.", 404);
  if (!effectiveCommentAgent(account).enabled) {
    throw new BackfillRefused(`O agente de comentários está desligado para @${account.username}. Ligue em Configurações › Agente de comentários.`);
  }
  if (!hasInstagramCredentials(account)) throw new BackfillRefused(`A conta @${account.username} está sem conexão com o Instagram.`);

  const result: BackfillResult = {
    posts: 0,
    commentsSeen: 0,
    draftsCreated: 0,
    skipped: { own: 0, replied: 0, drafted: 0, campaign: 0 },
    limitReached: false,
    stoppedByRateLimit: false,
    errors: [],
  };

  const context = await createInstagramContext(account, `agent-backfill:${account.id}`);
  let media;
  try {
    media = await getUserMedia({ context, limit: BACKFILL_POSTS });
  } catch (error) {
    result.errors.push(`Posts: ${message(error)}`);
    result.stoppedByRateLimit = isRateLimit(error);
    return result;
  }
  result.posts = media.length;
  const sinceMs = now - LOOKBACK_DAYS * 24 * 60 * 60_000;
  const queue = getDMQueue();

  for (const post of media) {
    let comments;
    try {
      comments = await getRecentMediaComments({ context, mediaId: post.id, sinceMs, max: BACKFILL_MAX_DRAFTS });
    } catch (error) {
      result.errors.push(`Comentários de ${post.id}: ${message(error)}`);
      if (isRateLimit(error)) {
        result.stoppedByRateLimit = true;
        break;
      }
      continue;
    }
    result.commentsSeen += comments.length;

    const candidates = comments.filter((c) => {
      if (!c.from?.id || c.from.id === account.instagramId) {
        result.skipped.own += 1;
        return false;
      }
      if ((c.replies?.data ?? []).some((r) => r.from?.id === account.instagramId)) {
        result.skipped.replied += 1;
        return false;
      }
      return true;
    });
    if (candidates.length === 0) continue;

    const ids = candidates.map((c) => c.id);
    const [drafted, byCampaign] = await Promise.all([
      prisma.commentAgentDraft.findMany({ where: { instagramAccountId: account.id, commentId: { in: ids } }, select: { commentId: true } }),
      prisma.dmLog.findMany({ where: { commentId: { in: ids }, status: "SENT" }, select: { commentId: true } }),
    ]);
    const draftedSet = new Set(drafted.map((d) => d.commentId));
    const campaignSet = new Set(byCampaign.map((d) => d.commentId));

    // Newest first: their private reply is still within Instagram's 7 days.
    candidates.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
    for (const c of candidates) {
      if (draftedSet.has(c.id)) {
        result.skipped.drafted += 1;
        continue;
      }
      if (campaignSet.has(c.id)) {
        result.skipped.campaign += 1;
        continue;
      }
      if (result.draftsCreated >= BACKFILL_MAX_DRAFTS) {
        result.limitReached = true;
        break;
      }
      let draftId: string;
      try {
        const created = Date.parse(c.timestamp);
        const draft = await prisma.commentAgentDraft.create({
          data: {
            workspaceId: account.workspaceId,
            instagramAccountId: account.id,
            commentId: c.id,
            mediaId: post.id,
            commentText: c.text ?? "",
            commenterId: c.from!.id,
            commenterName: c.from?.username ?? null,
            postCaption: post.caption ?? null,
            postPermalink: post.permalink ?? null,
            commentCreatedAt: Number.isNaN(created) ? null : new Date(created),
            source: "backfill",
          },
          select: { id: true },
        });
        draftId = draft.id;
      } catch (error) {
        if ((error as { code?: string }).code === "P2002") {
          result.skipped.drafted += 1;
          continue;
        }
        throw error;
      }
      await queue.add(
        AGENT_COMMENT_JOB_NAME,
        { instagramAccountId: account.instagramId, draftId },
        { jobId: `agent_${draftId}`, delay: result.draftsCreated * AGENT_CALL_SPACING_MS }
      );
      result.draftsCreated += 1;
    }
    if (result.limitReached) break;
  }
  return result;
}

/** Queues a sweep of one account now ("ao ligar"). */
export async function queueBackfill(accountId: string, instagramAccountId: string) {
  await getDMQueue().add(
    AGENT_BACKFILL_JOB_NAME,
    { accountId, instagramAccountId },
    { jobId: `agent_backfill_${accountId}_${Date.now()}`, attempts: 1 }
  );
}

/** Job "agent-backfill". A switched-off account is skipped quietly. */
export async function processAgentBackfill(job: Job<AgentBackfillJob>): Promise<void> {
  try {
    const result = await backfillAccount(job.data.accountId);
    console.log(`[Comment agent] Sweep of ${job.data.accountId}:`, JSON.stringify(result));
  } catch (error) {
    if (error instanceof BackfillRefused) return;
    throw error;
  }
}

/**
 * From the worker poll: sweeps every account with the sweep switched on whose
 * next sweep is due, only inside its sending hours. The next one is about an
 * hour later, with random slack.
 */
export async function scheduleDueBackfills(now = Date.now(), random = Math.random) {
  const accounts = await prisma.instagramAccount.findMany({
    where: {
      commentAgentBackfillEnabled: true,
      OR: [{ commentAgentBackfillNextAt: null }, { commentAgentBackfillNextAt: { lte: new Date(now) } }],
    },
    select: COMMENT_AGENT_ACCOUNT_SELECT,
  });
  let queued = 0;
  for (const account of accounts) {
    if (!effectiveCommentAgent(account).backfill) continue;
    if (!isWithinWindow(new Date(now), sendWindowOf(account))) continue;
    const claimed = await prisma.instagramAccount.updateMany({
      where: { id: account.id, commentAgentBackfillNextAt: account.commentAgentBackfillNextAt },
      data: { commentAgentBackfillNextAt: new Date(now + SWEEP_EVERY_MS + Math.floor(random() * SWEEP_SLACK_MS)) },
    });
    if (!claimed.count) continue;
    await queueBackfill(account.id, account.instagramId);
    queued += 1;
  }
  return queued;
}
