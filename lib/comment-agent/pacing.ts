/**
 * Paced sending of approved comment-agent drafts (jfs).
 *
 * An approved draft (by hand or auto-send, new or from the sweep) waits as
 * SENDING with dispatchedAt null. The pacer of its account releases drafts to
 * the agent-send job, most valuable first, only:
 *   - inside the account's sending hours,
 *   - within its hourly cap (every release counts, new and old comments),
 *   - for sweep drafts: one every 3 to 6 minutes, and only while
 *     "Percorrer comentários sem resposta" is on (off: they just wait).
 *
 * One scheduled run ("chain") per account, tracked in Redis. Approvals add a
 * "kick" run that sends what may go now and starts a chain only if none exists.
 */

import type { Job } from "bullmq";
import { prisma } from "@/lib/db/client";
import { AGENT_PACE_JOB_NAME, getDMQueue, getRedisConnection, type AgentPaceJob } from "@/lib/queue/client";
import { COMMENT_AGENT_ACCOUNT_SELECT, effectiveCommentAgent, sendWindowOf } from "./config";
import { sortByValue } from "./priority";
import {
  BACKFILL_MIN_GAP_MS,
  capFreeAt,
  estimateQueue,
  isWithinWindow,
  nextOpening,
  randomBackfillGap,
  type QueueEstimate,
} from "./schedule";
import { queueAgentSend } from "./drafts";

const HOUR_MS = 60 * 60_000;
const pacerKey = (accountId: string) => `comment-agent:pacer:${accountId}`;
const newJobId = (accountId: string, kind: string) =>
  `agent_pace_${kind}_${accountId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

const waitingWhere = (accountId: string) => ({
  instagramAccountId: accountId,
  status: "SENDING" as const,
  dispatchedAt: null,
});

const queueSelect = {
  id: true,
  source: true,
  category: true,
  action: true,
  commentCreatedAt: true,
  createdAt: true,
  privateReplySentAt: true,
} as const;

/** Asks the account's pacer to send what may go now (after an approval or a settings change). */
export async function kickPacer(accountId: string, instagramAccountId: string) {
  await getDMQueue().add(
    AGENT_PACE_JOB_NAME,
    { accountId, instagramAccountId, chain: false },
    { jobId: newJobId(accountId, "kick"), attempts: 1 }
  );
}

async function scheduleChain(accountId: string, instagramAccountId: string, delayMs: number, replace: boolean) {
  const redis = getRedisConnection();
  const jobId = newJobId(accountId, "chain");
  const ttl = Math.max(0, Math.round(delayMs)) + 15 * 60_000;
  const owned = replace
    ? await redis.set(pacerKey(accountId), jobId, "PX", ttl)
    : await redis.set(pacerKey(accountId), jobId, "PX", ttl, "NX");
  if (!owned) return false;
  await getDMQueue().add(
    AGENT_PACE_JOB_NAME,
    { accountId, instagramAccountId, chain: true },
    { jobId, delay: Math.max(0, Math.round(delayMs)), attempts: 3 }
  );
  return true;
}

export type PaceResult = { dispatched: string[]; nextInMs: number | null };

/** One pacing decision for an account at `now`: releases drafts and says when to look again. */
export async function pace(accountId: string, now = Date.now(), random = Math.random): Promise<PaceResult> {
  const account = await prisma.instagramAccount.findUnique({
    where: { id: accountId },
    select: COMMENT_AGENT_ACCOUNT_SELECT,
  });
  if (!account) return { dispatched: [], nextInMs: null };
  const agent = effectiveCommentAgent(account);
  // Agent off: everything waits until it is switched on again (that kicks the pacer).
  if (!agent.enabled) return { dispatched: [], nextInMs: null };

  const waiting = await prisma.commentAgentDraft.findMany({ where: waitingWhere(account.id), select: queueSelect });
  // Sweep off: its drafts wait where they are; new comments are not affected.
  const eligible = waiting.filter((d) => d.source !== "backfill" || agent.backfill);
  if (eligible.length === 0) return { dispatched: [], nextInMs: null };

  const window = sendWindowOf(account);
  if (!isWithinWindow(new Date(now), window)) {
    return { dispatched: [], nextInMs: nextOpening(new Date(now), window).getTime() - now + 5_000 };
  }

  const [recent, lastBackfillDraft] = await Promise.all([
    prisma.commentAgentDraft.findMany({
      where: { instagramAccountId: account.id, dispatchedAt: { gt: new Date(now - HOUR_MS) } },
      select: { dispatchedAt: true },
    }),
    prisma.commentAgentDraft.findFirst({
      where: { instagramAccountId: account.id, source: "backfill", dispatchedAt: { not: null } },
      orderBy: { dispatchedAt: "desc" },
      select: { dispatchedAt: true },
    }),
  ]);
  const sends = recent.map((r) => r.dispatchedAt!.getTime());
  let lastBackfill = lastBackfillDraft?.dispatchedAt?.getTime() ?? null;
  let backfillReleased = false;

  const dispatched: string[] = [];
  for (const draft of sortByValue(eligible, now)) {
    if (capFreeAt(now, sends, agent.maxPerHour) > now) break;
    if (draft.source === "backfill") {
      if (backfillReleased) continue;
      if (lastBackfill !== null && now - lastBackfill < BACKFILL_MIN_GAP_MS) continue;
    }
    const claimed = await prisma.commentAgentDraft.updateMany({
      where: { id: draft.id, status: "SENDING", dispatchedAt: null },
      data: { dispatchedAt: new Date(now) },
    });
    if (!claimed.count) continue;
    dispatched.push(draft.id);
    sends.push(now);
    if (draft.source === "backfill") {
      backfillReleased = true;
      lastBackfill = now;
    }
  }

  const remaining = eligible.filter((d) => !dispatched.includes(d.id));
  if (remaining.length === 0) return { dispatched, nextInMs: null };

  let next = now + 5_000;
  if (remaining.every((d) => d.source === "backfill") && lastBackfill !== null) {
    next = Math.max(next, lastBackfill + randomBackfillGap(random));
  }
  next = capFreeAt(next, sends, agent.maxPerHour);
  next = nextOpening(new Date(next), window).getTime();
  return { dispatched, nextInMs: next - now };
}

/** Job "agent-pace". */
export async function processAgentPace(job: Job<AgentPaceJob>): Promise<void> {
  const { accountId, instagramAccountId, chain } = job.data;
  const redis = getRedisConnection();
  // A chain run that is no longer the account's scheduled one steps aside.
  if (chain && (await redis.get(pacerKey(accountId))) !== job.id) return;

  const { dispatched, nextInMs } = await pace(accountId);
  for (const draftId of dispatched) await queueAgentSend(draftId, instagramAccountId);

  if (nextInMs === null) {
    if (chain) await redis.del(pacerKey(accountId));
    return;
  }
  await scheduleChain(accountId, instagramAccountId, nextInMs, chain);
}

/**
 * When each queued draft of an account should go out, for the review page.
 * `paused` when it waits for a switch (agent off, or sweep off for old comments).
 */
export async function queueEstimates(accountId: string, now = Date.now()): Promise<Map<string, QueueEstimate & { paused: boolean }>> {
  const result = new Map<string, QueueEstimate & { paused: boolean }>();
  const account = await prisma.instagramAccount.findUnique({ where: { id: accountId }, select: COMMENT_AGENT_ACCOUNT_SELECT });
  if (!account) return result;
  const agent = effectiveCommentAgent(account);
  const waiting = await prisma.commentAgentDraft.findMany({ where: waitingWhere(account.id), select: queueSelect });
  const paused = waiting.filter((d) => !agent.enabled || (d.source === "backfill" && !agent.backfill));
  for (const d of paused) result.set(d.id, { id: d.id, estimatedSendAt: "", directExpiresFirst: false, paused: true });
  const moving = waiting.filter((d) => !paused.includes(d));
  if (moving.length === 0) return result;

  const [recent, lastBackfillDraft] = await Promise.all([
    prisma.commentAgentDraft.findMany({
      where: { instagramAccountId: account.id, dispatchedAt: { gt: new Date(now - HOUR_MS) } },
      select: { dispatchedAt: true },
    }),
    prisma.commentAgentDraft.findFirst({
      where: { instagramAccountId: account.id, source: "backfill", dispatchedAt: { not: null } },
      orderBy: { dispatchedAt: "desc" },
      select: { dispatchedAt: true },
    }),
  ]);
  for (const e of estimateQueue({
    drafts: moving,
    recentSends: recent.map((r) => r.dispatchedAt!.getTime()),
    lastSendAt: lastBackfillDraft?.dispatchedAt?.getTime() ?? null,
    window: sendWindowOf(account),
    maxPerHour: agent.maxPerHour,
    now,
  })) {
    result.set(e.id, { ...e, paused: false });
  }
  return result;
}

/** Safety net from the worker poll: kicks the pacer of every account with queued drafts. */
export async function kickWaitingPacers() {
  const accounts = await prisma.commentAgentDraft.findMany({
    where: { status: "SENDING", dispatchedAt: null },
    distinct: ["instagramAccountId"],
    select: { instagramAccountId: true, instagramAccount: { select: { instagramId: true } } },
  });
  for (const a of accounts) {
    const exists = await getRedisConnection().exists(pacerKey(a.instagramAccountId));
    if (!exists) await kickPacer(a.instagramAccountId, a.instagramAccount.instagramId);
  }
}
