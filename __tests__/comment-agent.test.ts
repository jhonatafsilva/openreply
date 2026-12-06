import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  keys: { findUnique: vi.fn(), update: vi.fn() },
  drafts: { create: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  accounts: { findFirst: vi.fn(), update: vi.fn() },
  dmLog: { findFirst: vi.fn() },
  context: vi.fn(), eval: vi.fn(), add: vi.fn(),
}));
vi.mock("@/lib/db/client", () => ({
  prisma: { serviceKey: state.keys, commentAgentDraft: state.drafts, instagramAccount: state.accounts, dmLog: state.dmLog },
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
  createInstagramContext: vi.fn(), getUserMedia: vi.fn(), hasInstagramCredentials: () => true,
  hideComment: vi.fn(), sendCommentReply: vi.fn(), sendPrivateReply: vi.fn(),
}));

import { announcesDirect, decisionToDraft, parseAgentDecision } from "../lib/comment-agent/contract";
import { effectiveCommentAgent, envRouteFor } from "../lib/comment-agent/config";
import { PATCH as patchAgent } from "../app/api/instagram/accounts/[id]/comment-agent/route";
import { processAgentComment, queueAgentDraft } from "../lib/comment-agent/drafts";
import { splitJudgeVerdict } from "../lib/comment-agent/verdict";
import type { Job } from "bullmq";
import type { AgentCommentJob } from "../lib/queue/client";
import { GET as listDrafts } from "../app/api/agent/drafts/route";
import { POST as approve } from "../app/api/agent/drafts/[id]/approve/route";
import { POST as discard } from "../app/api/agent/drafts/[id]/discard/route";
import { POST as retry } from "../app/api/agent/drafts/[id]/retry/route";

const token = `orp_${"a".repeat(43)}`;
const key = (scopes: string[]) => ({ id: "key", workspaceId: "ws", scopes, expiresAt: new Date("2099-01-01"), revokedAt: null });
const req = (path: string, init: RequestInit & { auth?: boolean } = {}) => {
  const { auth = true, ...rest } = init;
  return new Request(`https://example.test${path}`, {
    ...rest,
    headers: { ...(auth ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", ...(rest.headers ?? {}) },
  });
};
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const comment = { instagramAccountId: "ig1", accountConnectionId: "acc1", commentId: "c1", commentText: "é normal?", commenterId: "u1", commenterName: "ana", mediaId: "m1" };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  vi.stubEnv("NEXTAUTH_URL", "https://example.test");
  vi.stubEnv("COMMENT_AGENT_ROUTES", JSON.stringify({ "shihtzu.app": "https://agent.test/hook" }));
  vi.stubEnv("COMMENT_AGENT_SECRET", "segredo");
  state.keys.findUnique.mockResolvedValue(key(["campaigns:read", "campaigns:write"]));
  state.keys.update.mockResolvedValue({});
  state.eval.mockReset().mockResolvedValue(1);
  state.context.mockResolvedValue(null);
  state.accounts.findFirst.mockResolvedValue({ id: "acc1", workspaceId: "ws", username: "ShihTzu.app" });
});

describe("agent decision contract", () => {
  it("accepts a reply and maps it to a draft awaiting review", () => {
    const decision = parseAgentDecision({ acao: "responder", respostaPublica: "Oi!", categoria: "elogio", confianca: 0.9, motivo: "elogio", fontes: [] });
    expect(decisionToDraft(decision)).toMatchObject({ action: "responder", publicReply: "Oi!", privateMessage: null, status: "AWAITING_REVIEW" });
  });

  it("maps ignorar to IGNORED", () => {
    const decision = parseAgentDecision({ acao: "ignorar", categoria: "spam", confianca: 0.8 });
    expect(decisionToDraft(decision).status).toBe("IGNORED");
  });

  it.each([
    [{ acao: "curtir", categoria: "x", confianca: 0.5 }],
    [{ acao: "responder", categoria: "x", confianca: 0.5 }],
    [{ acao: "responder_e_direct", respostaPublica: "a", categoria: "x", confianca: 0.5 }],
    [{ acao: "responder", respostaPublica: "a", categoria: "x", confianca: 2 }],
  ])("rejects %j", (body) => {
    expect(() => parseAgentDecision(body)).toThrow(/Resposta inválida do agente/);
  });
});

describe("routing", () => {
  it("finds the env route case-insensitively", () => {
    expect(envRouteFor(" @ShihTzu.App")).toBe("https://agent.test/hook");
    expect(envRouteFor("gatolaranja.app")).toBeNull();
  });

  it("stays off for accounts without a route", async () => {
    state.accounts.findFirst.mockResolvedValue({ id: "acc2", workspaceId: "ws", username: "gatolaranja.app" });
    expect(await queueAgentDraft(comment)).toBeNull();
    expect(state.drafts.create).not.toHaveBeenCalled();
  });
});

describe("draft idempotency", () => {
  it("creates one draft and one agent job per comment", async () => {
    state.drafts.create.mockResolvedValueOnce({ id: "d1" }).mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
    expect(await queueAgentDraft(comment)).toBe("d1");
    expect(await queueAgentDraft(comment)).toBeNull();
    expect(state.add).toHaveBeenCalledTimes(1);
    expect(state.add).toHaveBeenCalledWith("agent-comment", { instagramAccountId: "ig1", draftId: "d1" }, { jobId: "agent_d1" });
  });
});

describe("draft routes", () => {
  it("lists awaiting drafts of the key's workspace", async () => {
    state.drafts.findMany.mockResolvedValue([{ id: "d1", status: "AWAITING_REVIEW", instagramAccount: { username: "shihtzu.app" } }]);
    const response = await listDrafts(req("/api/agent/drafts"));
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual({ drafts: [{ id: "d1", status: "AWAITING_REVIEW", username: "shihtzu.app", queue: null }], nextCursor: null });
    expect(state.drafts.findMany.mock.calls[0][0].where).toEqual({ workspaceId: "ws", status: "AWAITING_REVIEW" });
  });

  it("refuses without a key or session, and a read-only key on actions", async () => {
    expect((await listDrafts(req("/api/agent/drafts", { auth: false }))).status).toBe(401);
    state.keys.findUnique.mockResolvedValue(key(["campaigns:read"]));
    expect((await approve(req("/api/agent/drafts/d1/approve", { method: "POST" }), params("d1"))).status).toBe(403);
    expect((await discard(req("/api/agent/drafts/d1/discard", { method: "POST" }), params("d1"))).status).toBe(403);
  });

  it("approves with edits and queues the send", async () => {
    state.drafts.findFirst.mockResolvedValue({ id: "d1", instagramAccountId: "acc1", status: "AWAITING_REVIEW", action: "responder", publicReply: "Oi", privateMessage: null, decidedAt: new Date(), instagramAccount: { instagramId: "ig1" } });
    state.drafts.updateMany.mockResolvedValue({ count: 1 });
    const response = await approve(req("/api/agent/drafts/d1/approve", { method: "POST", body: JSON.stringify({ publicReply: "Oi, tudo bem?" }) }), params("d1"));
    expect(response.status).toBe(200);
    expect(state.drafts.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: "d1", status: "AWAITING_REVIEW" },
      data: { status: "SENDING", action: "responder", publicReply: "Oi, tudo bem?", dispatchedAt: null },
    });
    // Approved drafts wait in the paced queue: the pacer of the account is kicked.
    expect(state.add).toHaveBeenCalledWith("agent-pace", { accountId: "acc1", instagramAccountId: "ig1", chain: false }, expect.objectContaining({ attempts: 1 }));
  });

  it("does not approve a sent draft or an empty reply", async () => {
    state.drafts.findFirst.mockResolvedValue({ id: "d1", status: "SENT", action: "responder", publicReply: "Oi", decidedAt: new Date(), instagramAccount: { instagramId: "ig1" } });
    expect((await approve(req("/api/agent/drafts/d1/approve", { method: "POST" }), params("d1"))).status).toBe(409);
    state.drafts.findFirst.mockResolvedValue({ id: "d1", status: "AWAITING_REVIEW", action: "chamar_humano", publicReply: null, privateMessage: null, decidedAt: new Date(), instagramAccount: { instagramId: "ig1" } });
    expect((await approve(req("/api/agent/drafts/d1/approve", { method: "POST" }), params("d1"))).status).toBe(400);
    expect(state.add).not.toHaveBeenCalled();
  });

  it("keeps the direct of an escalated draft and sends it on approval", async () => {
    const escalated = parseAgentDecision({ acao: "chamar_humano", respostaPublica: "te mandei no direct 🐶", mensagemDireta: "oi! olha isso", categoria: "dor_oportunidade", confianca: 0.5 });
    expect(decisionToDraft(escalated)).toMatchObject({ action: "chamar_humano", privateMessage: "oi! olha isso" });
    state.drafts.findFirst.mockResolvedValue({ id: "d1", instagramAccountId: "acc1", status: "AWAITING_REVIEW", action: "chamar_humano", publicReply: "te mandei no direct 🐶", privateMessage: "oi! olha isso", decidedAt: new Date(), instagramAccount: { instagramId: "ig1" } });
    state.drafts.updateMany.mockResolvedValue({ count: 1 });
    const response = await approve(req("/api/agent/drafts/d1/approve", { method: "POST" }), params("d1"));
    expect(response.status).toBe(200);
    expect(state.drafts.updateMany.mock.calls[0][0].data).toMatchObject({ action: "responder_e_direct", privateMessage: "oi! olha isso" });
  });

  it("refuses a public reply that promises a direct that does not exist", async () => {
    state.drafts.findFirst.mockResolvedValue({ id: "d1", instagramAccountId: "acc1", status: "AWAITING_REVIEW", action: "chamar_humano", publicReply: "te mandei mensagem no direct 🐶", privateMessage: null, decidedAt: new Date(), instagramAccount: { instagramId: "ig1" } });
    const response = await approve(req("/api/agent/drafts/d1/approve", { method: "POST" }), params("d1"));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("direct");
    expect(state.add).not.toHaveBeenCalled();
    expect(announcesDirect("passando pra responder 🙈")).toBe(false);
    expect(announcesDirect("olha nas solicitações de mensagem")).toBe(true);
  });

  it("discards a pending draft of the workspace", async () => {
    state.drafts.updateMany.mockResolvedValue({ count: 1 });
    const response = await discard(req("/api/agent/drafts/d1/discard", { method: "POST" }), params("d1"));
    expect(response.status).toBe(200);
    expect(state.drafts.updateMany.mock.calls[0][0].where).toMatchObject({ id: "d1", workspaceId: "ws" });
  });
});

describe("auto-send", () => {
  const draft = {
    id: "d1", status: "PENDING", commentId: "c1", commentText: "é normal?", commenterId: "u1", commenterName: "ana",
    mediaId: "m1", parentCommentId: null, postCaption: "legenda", postPermalink: "https://instagram.com/reel/x", createdAt: new Date(), commentCreatedAt: null,
    instagramAccount: { id: "acc1", username: "shihtzu.app", instagramId: "ig1" },
  };
  const job = { data: { instagramAccountId: "ig1", draftId: "d1" } } as Job<AgentCommentJob>;
  const answer = (body: object) =>
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status: 200 })));
  const reply = { acao: "responder", respostaPublica: "Oi!", categoria: "duvida_cuidado", confianca: 0.9 };

  beforeEach(() => {
    state.drafts.findUnique.mockResolvedValue(draft);
    state.drafts.update.mockResolvedValue({});
    vi.stubEnv("COMMENT_AGENT_AUTO_SEND", "outra.conta, @ShihTzu.App");
  });

  it("sends without review when the judge approved and the account is on the list", async () => {
    answer({ ...reply, envioAutomatico: true });
    await processAgentComment(job);
    expect(state.drafts.update.mock.calls[0][0].data).toMatchObject({ status: "SENDING", autoApproved: true, autoEligible: true, action: "responder" });
    expect(state.add).toHaveBeenCalledWith("agent-pace", { accountId: "acc1", instagramAccountId: "ig1", chain: false }, expect.anything());
  });

  it.each([
    ["the account is not on the list", { ...reply, envioAutomatico: true }, ""],
    ["the judge did not approve", { ...reply, envioAutomatico: false }, "shihtzu.app"],
    ["the agent did not say", reply, "shihtzu.app"],
    ["the action is chamar_humano", { ...reply, acao: "chamar_humano", envioAutomatico: true }, "shihtzu.app"],
    ["the action is ocultar", { acao: "ocultar", categoria: "spam", confianca: 0.9, envioAutomatico: true }, "shihtzu.app"],
  ])("waits for review when %s", async (_why, body, list) => {
    vi.stubEnv("COMMENT_AGENT_AUTO_SEND", list);
    answer(body);
    await processAgentComment(job);
    const data = state.drafts.update.mock.calls[0][0].data;
    expect(data.status).toBe("AWAITING_REVIEW");
    expect(data.autoApproved).toBeUndefined();
    expect(state.add).not.toHaveBeenCalled();
  });

  it("ignores unknown fields in the decision", () => {
    expect(parseAgentDecision({ ...reply, juiz: { nota: 9 } }).acao).toBe("responder");
  });

  it("lists only auto-sent drafts with ?auto=1", async () => {
    state.keys.findUnique.mockResolvedValue(key(["campaigns:read"]));
    state.drafts.findMany.mockResolvedValue([]);
    await listDrafts(req("/api/agent/drafts?status=all&auto=1"));
    expect(state.drafts.findMany.mock.calls[0][0].where).toEqual({ workspaceId: "ws", autoApproved: true });
  });
});

describe("retry", () => {
  it("regenerates a draft under review: clears the decision and asks the agent again", async () => {
    state.drafts.findFirst.mockResolvedValue({ id: "d1", status: "AWAITING_REVIEW", reviewedAt: null, decidedAt: new Date(), instagramAccount: { instagramId: "ig1" } });
    state.drafts.updateMany.mockResolvedValue({ count: 1 });
    const response = await retry(req("/api/agent/drafts/d1/retry", { method: "POST" }), params("d1"));
    expect(response.status).toBe(200);
    expect((await response.json()).data.status).toBe("PENDING");
    const call = state.drafts.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: "d1", status: "AWAITING_REVIEW" });
    expect(call.data).toMatchObject({ status: "PENDING", action: null, publicReply: null, privateMessage: null, decidedAt: null });
    expect(state.add).toHaveBeenCalledWith("agent-comment", { instagramAccountId: "ig1", draftId: "d1" }, expect.anything());
  });

  it("sends a failed send back to review without asking the agent", async () => {
    state.drafts.findFirst.mockResolvedValue({ id: "d1", status: "FAILED", reviewedAt: new Date(), decidedAt: new Date(), instagramAccount: { instagramId: "ig1" } });
    state.drafts.updateMany.mockResolvedValue({ count: 1 });
    const response = await retry(req("/api/agent/drafts/d1/retry", { method: "POST" }), params("d1"));
    expect((await response.json()).data.status).toBe("AWAITING_REVIEW");
    expect(state.add).not.toHaveBeenCalled();
  });

  it("refuses a sent draft", async () => {
    state.drafts.findFirst.mockResolvedValue({ id: "d1", status: "SENT", instagramAccount: { instagramId: "ig1" } });
    expect((await retry(req("/api/agent/drafts/d1/retry", { method: "POST" }), params("d1"))).status).toBe(409);
  });
});

describe("judge audit (auto-send off)", () => {
  const draft = {
    id: "d1", status: "PENDING", commentId: "c1", commentText: "oi", commenterId: "u1", commenterName: "ana",
    mediaId: "m1", parentCommentId: null, postCaption: "legenda", postPermalink: "https://instagram.com/reel/x", createdAt: new Date(), commentCreatedAt: null,
    instagramAccount: { id: "acc1", username: "shihtzu.app", instagramId: "ig1" },
  };
  const job = { data: { instagramAccountId: "ig1", draftId: "d1" } } as Job<AgentCommentJob>;

  beforeEach(() => {
    vi.stubEnv("COMMENT_AGENT_AUTO_SEND", "");
    state.drafts.findUnique.mockResolvedValue(draft);
    state.drafts.update.mockResolvedValue({});
  });

  it.each([[true, true], [false, false], [undefined, false]])("envioAutomatico %s stores autoEligible %s and waits for review", async (flag, eligible) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      acao: "responder", respostaPublica: "Oi!", categoria: "elogio", confianca: 0.9, motivo: "Juiz: aprovado (voz 0.85). Elogio.",
      ...(flag === undefined ? {} : { envioAutomatico: flag }),
    }), { status: 200 })));
    await processAgentComment(job);
    expect(state.drafts.update.mock.calls[0][0].data).toMatchObject({ status: "AWAITING_REVIEW", autoEligible: eligible });
    expect(state.add).not.toHaveBeenCalled();
  });

  it("lists only what the judge would auto-send with ?eligible=1", async () => {
    state.keys.findUnique.mockResolvedValue(key(["campaigns:read"]));
    state.drafts.findMany.mockResolvedValue([]);
    await listDrafts(req("/api/agent/drafts?eligible=1"));
    expect(state.drafts.findMany.mock.calls[0][0].where).toEqual({ workspaceId: "ws", status: "AWAITING_REVIEW", autoEligible: true });
  });

  it("clears autoEligible when regenerating", async () => {
    state.drafts.findFirst.mockResolvedValue({ id: "d1", status: "AWAITING_REVIEW", reviewedAt: null, decidedAt: new Date(), instagramAccount: { instagramId: "ig1" } });
    state.drafts.updateMany.mockResolvedValue({ count: 1 });
    await retry(req("/api/agent/drafts/d1/retry", { method: "POST" }), params("d1"));
    expect(state.drafts.updateMany.mock.calls[0][0].data).toMatchObject({ autoEligible: false });
  });

  it.each([
    ["Juiz: aprovado (voz 0.85). Dúvida de banho.", "Juiz: aprovado (voz 0.85).", "Dúvida de banho."],
    ["Juiz reprovou (tom de venda). Reescrever.", "Juiz reprovou (tom de venda).", "Reescrever."],
    ["Juiz: aprovado. Elogio.", "Juiz: aprovado.", "Elogio."],
    ["Elogio simples.", null, "Elogio simples."],
  ])("splits the judge verdict of %j", (reason, verdict, rest) => {
    expect(splitJudgeVerdict(reason)).toEqual({ verdict, rest });
  });
});

describe("effective comment agent (Settings x env)", () => {
  const base = { username: "shihtzu.app", commentAgentEnabled: false, commentAgentAutoSend: false, commentAgentUrl: null, commentAgentConfiguredAt: null };

  it("follows the env until someone touches Settings", () => {
    expect(effectiveCommentAgent(base)).toMatchObject({ enabled: true, autoSend: false, backfill: false, url: "https://agent.test/hook", source: "env", sendFrom: "08:00", sendUntil: "21:00", timezone: "America/Sao_Paulo", maxPerHour: 15 });
    expect(effectiveCommentAgent({ ...base, username: "gatolaranja.app" })).toMatchObject({ enabled: false, source: "off" });
  });

  it("obeys the switch once configured", () => {
    const touched = { ...base, commentAgentConfiguredAt: new Date() };
    expect(effectiveCommentAgent(touched)).toMatchObject({ enabled: false, source: "off" });
    expect(effectiveCommentAgent({ ...touched, commentAgentEnabled: true })).toMatchObject({ enabled: true, url: "https://agent.test/hook", source: "settings" });
    expect(effectiveCommentAgent({ ...touched, username: "gatolaranja.app", commentAgentEnabled: true, commentAgentUrl: "https://gato.test/hook" }))
      .toMatchObject({ enabled: true, url: "https://gato.test/hook", source: "settings" });
  });

  it("needs a URL and the secret", () => {
    const on = { ...base, username: "gatolaranja.app", commentAgentEnabled: true, commentAgentConfiguredAt: new Date() };
    expect(effectiveCommentAgent(on).enabled).toBe(false);
    vi.stubEnv("COMMENT_AGENT_SECRET", "");
    expect(effectiveCommentAgent(base).enabled).toBe(false);
  });

  it("auto-sends with the switch or the env list, never while off", () => {
    const on = { ...base, commentAgentEnabled: true, commentAgentConfiguredAt: new Date() };
    expect(effectiveCommentAgent({ ...on, commentAgentAutoSend: true }).autoSend).toBe(true);
    vi.stubEnv("COMMENT_AGENT_AUTO_SEND", "shihtzu.app");
    expect(effectiveCommentAgent(on).autoSend).toBe(true);
    expect(effectiveCommentAgent({ ...on, commentAgentEnabled: false, commentAgentAutoSend: true }).autoSend).toBe(false);
    vi.stubEnv("COMMENT_AGENT_AUTO_SEND", "");
  });

  it("does not draft comments of an account switched off in Settings", async () => {
    state.accounts.findFirst.mockResolvedValue({ id: "acc1", workspaceId: "ws", ...base, commentAgentConfiguredAt: new Date() });
    expect(await queueAgentDraft(comment)).toBeNull();
    expect(state.drafts.create).not.toHaveBeenCalled();
  });

  it("drafts for an account switched on with its own URL", async () => {
    state.accounts.findFirst.mockResolvedValue({ id: "acc2", workspaceId: "ws", ...base, username: "gatolaranja.app", commentAgentEnabled: true, commentAgentUrl: "https://gato.test/hook", commentAgentConfiguredAt: new Date() });
    state.drafts.create.mockResolvedValue({ id: "d9" });
    expect(await queueAgentDraft(comment)).toBe("d9");
  });

  it("the job stops when the switch was turned off meanwhile", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    state.drafts.findUnique.mockResolvedValue({
      id: "d1", status: "PENDING", commentId: "c1", commentText: "oi", commenterId: "u1", commenterName: null, mediaId: "m1", parentCommentId: null, createdAt: new Date(), commentCreatedAt: null,
      postCaption: "x", postPermalink: null, instagramAccount: { id: "acc1", instagramId: "ig1", ...base, commentAgentConfiguredAt: new Date() },
    });
    state.drafts.update.mockResolvedValue({});
    await processAgentComment({ data: { instagramAccountId: "ig1", draftId: "d1" } } as Job<AgentCommentJob>);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(state.drafts.update.mock.calls[0][0].data).toMatchObject({ status: "FAILED" });
  });
});

describe("PATCH /api/instagram/accounts/{id}/comment-agent", () => {
  const patch = (body: unknown, init: { auth?: boolean } = {}) =>
    patchAgent(req("/api/instagram/accounts/acc1/comment-agent", { method: "PATCH", body: JSON.stringify(body), ...init }), params("acc1"));
  const account = { id: "acc1", username: "shihtzu.app", instagramId: "ig1", commentAgentEnabled: false, commentAgentAutoSend: false, commentAgentUrl: null, commentAgentConfiguredAt: null, commentAgentBackfillEnabled: false };

  beforeEach(() => {
    state.accounts.findFirst.mockResolvedValue(account);
    state.accounts.update.mockImplementation(async ({ data }) => ({ ...account, ...data }));
  });

  it("needs a session or a key with campaigns:write", async () => {
    expect((await patch({ enabled: true }, { auth: false })).status).toBe(401);
    state.keys.findUnique.mockResolvedValue(key(["campaigns:read"]));
    expect((await patch({ enabled: true })).status).toBe(403);
    expect(state.accounts.update).not.toHaveBeenCalled();
  });

  it.each([[{ url: "http://agent.test/hook" }], [{ url: "não é url" }], [{ enabled: "sim" }], [{ extra: 1 }]])("rejects %j", async (body) => {
    expect((await patch(body)).status).toBe(400);
    expect(state.accounts.update).not.toHaveBeenCalled();
  });

  it("first touch keeps what the env applied and marks it configured", async () => {
    const response = await patch({ url: "https://novo.test/hook" });
    expect(response.status).toBe(200);
    const data = state.accounts.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ commentAgentEnabled: true, commentAgentUrl: "https://novo.test/hook" });
    expect(data.commentAgentConfiguredAt).toBeInstanceOf(Date);
    expect((await response.json()).data.commentAgent).toMatchObject({ enabled: true, url: "https://novo.test/hook", source: "settings" });
  });

  it("turns off and clears the URL", async () => {
    await patch({ enabled: false, url: "" });
    expect(state.accounts.update.mock.calls[0][0].data).toMatchObject({ commentAgentEnabled: false, commentAgentUrl: null });
  });

  it("only touches accounts of the key's workspace", async () => {
    state.accounts.findFirst.mockResolvedValue(null);
    expect((await patch({ enabled: true })).status).toBe(404);
    expect(state.accounts.findFirst.mock.calls[0][0].where).toEqual({ id: "acc1", workspaceId: "ws" });
  });
});
