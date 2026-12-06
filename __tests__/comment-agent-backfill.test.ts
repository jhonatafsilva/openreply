import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  class MetaApiError extends Error {
    constructor(public code: number, message = "meta") { super(message); }
  }
  class RateLimitError extends MetaApiError {
    constructor() { super(368, "rate"); }
  }
  return {
    MetaApiError, RateLimitError,
    keys: { findUnique: vi.fn(), update: vi.fn() },
    accounts: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    drafts: { findUnique: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    dmLog: { findMany: vi.fn(), findFirst: vi.fn() },
    context: vi.fn(), eval: vi.fn(), add: vi.fn(),
    media: vi.fn(), comments: vi.fn(), reply: vi.fn(), privateReply: vi.fn(),
  };
});
vi.mock("@/lib/db/client", () => ({
  prisma: { serviceKey: state.keys, instagramAccount: state.accounts, commentAgentDraft: state.drafts, dmLog: state.dmLog },
}));
vi.mock("@/lib/workspace-access", () => ({ getCurrentWorkspaceContext: state.context, canManageWorkspace: (role: string) => ["OWNER", "ADMIN"].includes(role) }));
vi.mock("ioredis", () => ({ default: class { status = "ready"; eval = state.eval; listenerCount() { return 1; } } }));
vi.mock("@/lib/queue/client", () => ({
  AGENT_COMMENT_JOB_NAME: "agent-comment",
  AGENT_SEND_JOB_NAME: "agent-send",
  AGENT_PACE_JOB_NAME: "agent-pace",
  AGENT_BACKFILL_JOB_NAME: "agent-backfill",
  getDMQueue: () => ({ add: state.add }),
  getRedisConnection: () => ({
    get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue("OK"),
    del: vi.fn().mockResolvedValue(1), exists: vi.fn().mockResolvedValue(0),
  }),
}));
vi.mock("@/lib/instagram/provider", () => ({
  MetaApiError: state.MetaApiError,
  RateLimitError: state.RateLimitError,
  createInstagramContext: vi.fn().mockResolvedValue({ provider: "ZERNIO" }),
  hasInstagramCredentials: () => true,
  getUserMedia: state.media,
  getRecentMediaComments: state.comments,
  sendCommentReply: state.reply,
  sendPrivateReply: state.privateReply,
  hideComment: vi.fn(),
}));

import { capFreeAt, estimateQueue, isWithinWindow, nextOpening } from "../lib/comment-agent/schedule";
import { sortByValue, DIRECT_WINDOW_MS } from "../lib/comment-agent/priority";
import { pace } from "../lib/comment-agent/pacing";
import { backfillAccount, BackfillRefused, scheduleDueBackfills } from "../lib/comment-agent/backfill";
import { processAgentSend } from "../lib/comment-agent/drafts";
import { POST as backfillRoute } from "../app/api/instagram/accounts/[id]/comment-agent/backfill/route";
import { PATCH as patchAgent } from "../app/api/instagram/accounts/[id]/comment-agent/route";
import type { Job } from "bullmq";
import type { AgentSendJob } from "../lib/queue/client";

const SP = "America/Sao_Paulo"; // UTC-3, no DST
/** A São Paulo wall-clock time on 2026-12-06 as a timestamp. */
const sp = (hhmm: string, day = 6) => Date.parse(`2026-12-${String(day).padStart(2, "0")}T${hhmm}:00-03:00`);
const DAY = 24 * 60 * 60_000;

const token = `orp_${"a".repeat(43)}`;
const req = (path: string, init: RequestInit = {}) =>
  new Request(`https://example.test${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

const account = {
  id: "acc1", username: "shihtzu.app", instagramId: "ig1", workspaceId: "ws",
  commentAgentEnabled: true, commentAgentAutoSend: false, commentAgentUrl: "https://agent.test/hook",
  commentAgentConfiguredAt: new Date("2026-12-01"), commentAgentBackfillEnabled: true, commentAgentBackfillNextAt: null,
  commentAgentSendFrom: "08:00", commentAgentSendUntil: "21:00", commentAgentTimezone: SP, commentAgentMaxPerHour: 15,
  provider: "ZERNIO", metaLogin: "INSTAGRAM", zernioAccountId: "z1", accessToken: "",
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  vi.stubEnv("NEXTAUTH_URL", "https://example.test");
  vi.stubEnv("COMMENT_AGENT_SECRET", "segredo");
  vi.stubEnv("COMMENT_AGENT_ROUTES", "");
  state.keys.findUnique.mockResolvedValue({ id: "key", workspaceId: "ws", scopes: ["campaigns:read", "campaigns:write"], expiresAt: new Date("2099-01-01"), revokedAt: null });
  state.keys.update.mockResolvedValue({});
  state.eval.mockReset().mockResolvedValue(1);
  state.accounts.findUnique.mockResolvedValue(account);
  state.accounts.findFirst.mockResolvedValue(account);
  state.drafts.updateMany.mockResolvedValue({ count: 1 });
  state.drafts.update.mockResolvedValue({});
  state.drafts.findMany.mockResolvedValue([]);
  state.drafts.findFirst.mockResolvedValue(null);
  state.dmLog.findMany.mockResolvedValue([]);
  state.dmLog.findFirst.mockResolvedValue(null);
});

describe("sending hours", () => {
  const day = { from: "08:00", until: "21:00", timezone: SP };
  const night = { from: "20:00", until: "02:00", timezone: SP };

  it("opens and closes on the hour", () => {
    expect(isWithinWindow(new Date(sp("07:59")), day)).toBe(false);
    expect(isWithinWindow(new Date(sp("08:00")), day)).toBe(true);
    expect(isWithinWindow(new Date(sp("20:59")), day)).toBe(true);
    expect(isWithinWindow(new Date(sp("21:00")), day)).toBe(false);
  });

  it("crosses midnight", () => {
    expect(isWithinWindow(new Date(sp("23:30")), night)).toBe(true);
    expect(isWithinWindow(new Date(sp("01:59")), night)).toBe(true);
    expect(isWithinWindow(new Date(sp("02:00")), night)).toBe(false);
    expect(isWithinWindow(new Date(sp("12:00")), night)).toBe(false);
    expect(nextOpening(new Date(sp("12:00")), night).getTime()).toBe(sp("20:00"));
  });

  it("waits for the next opening, tomorrow if needed", () => {
    expect(nextOpening(new Date(sp("22:15")), day).getTime()).toBe(sp("08:00", 7));
    expect(nextOpening(new Date(sp("06:00")), day).getTime()).toBe(sp("08:00"));
    expect(nextOpening(new Date(sp("10:00")), day).getTime()).toBe(sp("10:00"));
  });

  it("is open all day when from equals until", () => {
    expect(isWithinWindow(new Date(sp("03:00")), { from: "00:00", until: "00:00", timezone: SP })).toBe(true);
  });
});

describe("hourly cap", () => {
  it("frees a slot an hour after the oldest send in the window", () => {
    const now = sp("12:00");
    const sends = Array.from({ length: 15 }, (_, i) => now - 50 * 60_000 + i * 60_000);
    expect(capFreeAt(now, sends, 15)).toBe(sends[0] + 60 * 60_000);
    expect(capFreeAt(now, sends.slice(1), 15)).toBe(now);
    expect(capFreeAt(now, sends, 30)).toBe(now);
  });
});

describe("mais valiosos primeiro", () => {
  const now = sp("12:00");
  const d = (id: string, category: string, ageDays: number, action = "responder") => ({
    id, category, action, source: "webhook", commentCreatedAt: new Date(now - ageDays * DAY), createdAt: new Date(now), privateReplySentAt: null,
  });

  it("puts sale directs about to expire first, then sales, questions and the rest, newest first", () => {
    const order = sortByValue([
      d("elogio", "elogio", 0),
      d("duvida-velha", "duvida_cuidado", 3),
      d("duvida-nova", "duvida_saude", 1),
      d("pedido-sem-direct", "pedido_produto", 0),
      d("dor-vence-cedo", "dor_oportunidade", 6.5, "responder_e_direct"),
      d("pedido-vence-tarde", "pedido_produto", 2, "responder_e_direct"),
      d("pedido-vencido", "pedido_produto", 8, "responder_e_direct"),
    ], now).map((x) => x.id);
    expect(order).toEqual(["dor-vence-cedo", "pedido-vence-tarde", "pedido-sem-direct", "pedido-vencido", "duvida-nova", "duvida-velha", "elogio"]);
  });

  it("estimates the queue and warns when the direct expires before its turn", () => {
    const late = sp("22:00");
    const [first] = estimateQueue({
      drafts: [{ ...d("x", "pedido_produto", 6.9, "responder_e_direct"), source: "backfill" }],
      recentSends: [], lastSendAt: null, window: { from: "08:00", until: "21:00", timezone: SP }, maxPerHour: 15, now: late,
    });
    expect(first.estimatedSendAt).toBe(new Date(sp("08:00", 7)).toISOString());
    expect(first.directExpiresFirst).toBe(true);
  });
});

describe("pacer", () => {
  const waiting = (id: string, source: string, category = "elogio") => ({
    id, source, category, action: "responder", commentCreatedAt: new Date(sp("11:00")), createdAt: new Date(sp("11:00")), privateReplySentAt: null,
  });
  const setQueue = (drafts: unknown[], recent: number[] = [], lastBackfill: number | null = null) => {
    state.drafts.findMany.mockImplementation(async ({ where }) =>
      where.dispatchedAt === null ? drafts : recent.map((t) => ({ dispatchedAt: new Date(t) })));
    state.drafts.findFirst.mockResolvedValue(lastBackfill === null ? null : { dispatchedAt: new Date(lastBackfill) });
  };

  it("releases new comments now and one old comment, most valuable first", async () => {
    setQueue([waiting("old-elogio", "backfill"), waiting("old-pedido", "backfill", "pedido_produto"), waiting("new", "webhook")]);
    const now = sp("12:00");
    const result = await pace("acc1", now, () => 0);
    expect(result.dispatched).toEqual(["old-pedido", "new"]);
    expect(result.nextInMs).toBe(3 * 60_000);
  });

  it("keeps old comments 3+ minutes apart", async () => {
    const now = sp("12:00");
    setQueue([waiting("old", "backfill")], [now - 60_000], now - 60_000);
    const result = await pace("acc1", now, () => 0);
    expect(result.dispatched).toEqual([]);
    expect(result.nextInMs).toBe(2 * 60_000);
  });

  it("stops at the hourly cap and waits for a free slot", async () => {
    const now = sp("12:00");
    const sends = Array.from({ length: 15 }, (_, i) => now - 59 * 60_000 + i * 60_000);
    setQueue([waiting("new", "webhook")], sends);
    const result = await pace("acc1", now);
    expect(result.dispatched).toEqual([]);
    expect(result.nextInMs).toBe(60_000);
  });

  it("waits outside the sending hours until the opening", async () => {
    setQueue([waiting("new", "webhook")]);
    const now = sp("22:00");
    const result = await pace("acc1", now);
    expect(result.dispatched).toEqual([]);
    expect(now + result.nextInMs!).toBe(sp("08:00", 7) + 5_000);
  });

  it("leaves old comments waiting while the sweep is off, new ones still go", async () => {
    state.accounts.findUnique.mockResolvedValue({ ...account, commentAgentBackfillEnabled: false });
    setQueue([waiting("old", "backfill", "pedido_produto"), waiting("new", "webhook")]);
    const result = await pace("acc1", sp("12:00"));
    expect(result.dispatched).toEqual(["new"]);
    expect(result.nextInMs).toBeNull();
    expect(state.drafts.updateMany).toHaveBeenCalledTimes(1);
  });

  it("does nothing while the agent is off", async () => {
    state.accounts.findUnique.mockResolvedValue({ ...account, commentAgentEnabled: false });
    setQueue([waiting("new", "webhook")]);
    expect(await pace("acc1", sp("12:00"))).toEqual({ dispatched: [], nextInMs: null });
  });
});

describe("sweep of old comments", () => {
  const c = (id: string, from: string, replies: string[] = [], minutesAgo = 60) => ({
    id, text: `comentário ${id}`, timestamp: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    from: { id: from, username: `u${from}` }, replies: { data: replies.map((r) => ({ id: `r${r}`, from: { id: r } })) },
  });

  beforeEach(() => {
    state.media.mockResolvedValue([{ id: "p1", caption: "legenda", permalink: "https://instagram.com/reel/p1" }]);
    state.drafts.create.mockImplementation(async ({ data }) => ({ id: `d-${data.commentId}` }));
  });

  it("drafts only comments without a reply, draft or campaign DM, not the account's own", async () => {
    state.comments.mockResolvedValue([
      c("own", "ig1"), c("answered", "u1", ["ig1"]), c("drafted", "u2"), c("campaign", "u3"), c("new", "u4", ["u9"]),
    ]);
    state.drafts.findMany.mockResolvedValue([{ commentId: "drafted" }]);
    state.dmLog.findMany.mockResolvedValue([{ commentId: "campaign" }]);
    const result = await backfillAccount("acc1");
    expect(result).toMatchObject({ posts: 1, commentsSeen: 5, draftsCreated: 1, skipped: { own: 1, replied: 1, drafted: 1, campaign: 1 } });
    expect(state.drafts.create.mock.calls[0][0].data).toMatchObject({ commentId: "new", source: "backfill", postCaption: "legenda" });
    expect(state.drafts.create.mock.calls[0][0].data.commentCreatedAt).toBeInstanceOf(Date);
    expect(state.add).toHaveBeenCalledWith("agent-comment", { instagramAccountId: "ig1", draftId: "d-new" }, { jobId: "agent_d-new", delay: 0 });
  });

  it("is idempotent when a draft appears meanwhile", async () => {
    state.comments.mockResolvedValue([c("race", "u1")]);
    state.drafts.create.mockRejectedValue(Object.assign(new Error("dup"), { code: "P2002" }));
    const result = await backfillAccount("acc1");
    expect(result.draftsCreated).toBe(0);
    expect(result.skipped.drafted).toBe(1);
    expect(state.add).not.toHaveBeenCalled();
  });

  it("stops at 200 drafts per sweep, spacing the agent calls", async () => {
    state.comments.mockResolvedValue(Array.from({ length: 205 }, (_, i) => c(`c${i}`, `u${i}`, [], i)));
    const result = await backfillAccount("acc1");
    expect(result.draftsCreated).toBe(200);
    expect(result.limitReached).toBe(true);
    expect(state.add.mock.calls[199][2]).toEqual({ jobId: "agent_d-c199", delay: 199 * 15_000 });
  });

  it("stops reading when Instagram rate limits", async () => {
    state.media.mockResolvedValue([{ id: "p1" }, { id: "p2" }]);
    state.comments.mockRejectedValue(new state.RateLimitError());
    const result = await backfillAccount("acc1");
    expect(result.stoppedByRateLimit).toBe(true);
    expect(state.comments).toHaveBeenCalledTimes(1);
  });

  it("refuses while the agent is off", async () => {
    state.accounts.findUnique.mockResolvedValue({ ...account, commentAgentEnabled: false });
    await expect(backfillAccount("acc1")).rejects.toBeInstanceOf(BackfillRefused);
  });

  it("'Varrer agora' needs the switch on or a confirmation", async () => {
    state.accounts.findFirst.mockResolvedValue({ id: "acc1", username: "shihtzu.app", commentAgentBackfillEnabled: false });
    state.comments.mockResolvedValue([]);
    expect((await backfillRoute(req("/x", { method: "POST" }), params("acc1"))).status).toBe(409);
    const ok = await backfillRoute(req("/x", { method: "POST", body: JSON.stringify({ confirm: true }) }), params("acc1"));
    expect(ok.status).toBe(200);
    expect((await ok.json()).data).toMatchObject({ posts: 1, draftsCreated: 0 });
  });

  it("schedules sweeps only inside the sending hours, about every hour", async () => {
    state.accounts.findMany.mockResolvedValue([account]);
    state.accounts.updateMany.mockResolvedValue({ count: 1 });
    expect(await scheduleDueBackfills(sp("23:00"))).toBe(0);
    expect(await scheduleDueBackfills(sp("12:00"), () => 0.5)).toBe(1);
    expect(state.accounts.updateMany.mock.calls[0][0].data.commentAgentBackfillNextAt.getTime()).toBe(sp("12:00") + 65 * 60_000);
    expect(state.add).toHaveBeenCalledWith("agent-backfill", { accountId: "acc1", instagramAccountId: "ig1" }, expect.anything());
  });
});

describe("expired private reply", () => {
  const job = { data: { instagramAccountId: "ig1", draftId: "d1" } } as Job<AgentSendJob>;
  const draft = (ageDays: number) => ({
    id: "d1", status: "SENDING", action: "responder_e_direct", commentId: "c1", mediaId: "m1",
    publicReply: "Oi!", privateMessage: "Link aqui", publicReplySentAt: null, privateReplySentAt: null, hiddenAt: null,
    commentCreatedAt: new Date(Date.now() - ageDays * DAY), createdAt: new Date(),
    instagramAccount: account,
  });

  it("sends only the public reply after 7 days and records it", async () => {
    state.drafts.findUnique.mockResolvedValue(draft(8));
    await processAgentSend(job);
    expect(state.reply).toHaveBeenCalled();
    expect(state.privateReply).not.toHaveBeenCalled();
    const updates = state.drafts.update.mock.calls.map((call) => call[0].data);
    expect(updates).toContainEqual({ directSkippedReason: expect.stringContaining("7 dias") });
    expect(updates.at(-1)).toMatchObject({ status: "SENT" });
  });

  it("still sends the direct within 7 days", async () => {
    state.drafts.findUnique.mockResolvedValue(draft(6.9));
    await processAgentSend(job);
    expect(state.privateReply).toHaveBeenCalled();
    expect(DIRECT_WINDOW_MS).toBe(7 * DAY);
  });
});

describe("PATCH comment-agent: sweep, hours and cap", () => {
  const patch = (body: unknown) => patchAgent(req("/x", { method: "PATCH", body: JSON.stringify(body) }), params("acc1"));

  beforeEach(() => {
    state.accounts.findFirst.mockResolvedValue({ ...account, commentAgentBackfillEnabled: false });
    state.accounts.update.mockImplementation(async ({ data }) => ({ ...account, ...data }));
  });

  it.each([
    [{ sendFrom: "8h" }], [{ sendUntil: "24:00" }], [{ timezone: "Lua/Base" }], [{ maxPerHour: 31 }], [{ maxPerHour: 0 }], [{ backfill: "sim" }],
  ])("rejects %j", async (body) => {
    expect((await patch(body)).status).toBe(400);
    expect(state.accounts.update).not.toHaveBeenCalled();
  });

  it("saves hours and cap, and kicks the pacer", async () => {
    const response = await patch({ sendFrom: "20:00", sendUntil: "02:00", timezone: SP, maxPerHour: 10 });
    expect(response.status).toBe(200);
    expect(state.accounts.update.mock.calls[0][0].data).toMatchObject({
      commentAgentSendFrom: "20:00", commentAgentSendUntil: "02:00", commentAgentTimezone: SP, commentAgentMaxPerHour: 10,
    });
    expect(state.add).toHaveBeenCalledWith("agent-pace", expect.objectContaining({ accountId: "acc1" }), expect.anything());
  });

  it("switching the sweep on schedules it", async () => {
    await patch({ backfill: true });
    expect(state.accounts.update.mock.calls[0][0].data).toMatchObject({ commentAgentBackfillEnabled: true });
    expect(state.accounts.update.mock.calls[0][0].data.commentAgentBackfillNextAt).toBeInstanceOf(Date);
  });
});
