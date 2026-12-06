import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  keys: { findUnique: vi.fn(), update: vi.fn() },
  drafts: { create: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  accounts: { findFirst: vi.fn() },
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
  getDMQueue: () => ({ add: state.add }),
  getRedisConnection: () => ({ get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue("OK") }),
}));
vi.mock("@/lib/instagram/provider", () => ({
  createInstagramContext: vi.fn(), getUserMedia: vi.fn(), hasInstagramCredentials: () => true,
  hideComment: vi.fn(), sendCommentReply: vi.fn(), sendPrivateReply: vi.fn(),
}));

import { decisionToDraft, parseAgentDecision } from "../lib/comment-agent/contract";
import { agentRouteFor } from "../lib/comment-agent/config";
import { queueAgentDraft } from "../lib/comment-agent/drafts";
import { GET as listDrafts } from "../app/api/agent/drafts/route";
import { POST as approve } from "../app/api/agent/drafts/[id]/approve/route";
import { POST as discard } from "../app/api/agent/drafts/[id]/discard/route";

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
  it("is case-insensitive and needs the secret", () => {
    expect(agentRouteFor("@ShihTzu.App")).toBe("https://agent.test/hook");
    vi.stubEnv("COMMENT_AGENT_SECRET", "");
    expect(agentRouteFor("shihtzu.app")).toBeNull();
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
    expect((await response.json()).data).toEqual({ drafts: [{ id: "d1", status: "AWAITING_REVIEW", username: "shihtzu.app" }], nextCursor: null });
    expect(state.drafts.findMany.mock.calls[0][0].where).toEqual({ workspaceId: "ws", status: "AWAITING_REVIEW" });
  });

  it("refuses without a key or session, and a read-only key on actions", async () => {
    expect((await listDrafts(req("/api/agent/drafts", { auth: false }))).status).toBe(401);
    state.keys.findUnique.mockResolvedValue(key(["campaigns:read"]));
    expect((await approve(req("/api/agent/drafts/d1/approve", { method: "POST" }), params("d1"))).status).toBe(403);
    expect((await discard(req("/api/agent/drafts/d1/discard", { method: "POST" }), params("d1"))).status).toBe(403);
  });

  it("approves with edits and queues the send", async () => {
    state.drafts.findFirst.mockResolvedValue({ id: "d1", status: "AWAITING_REVIEW", action: "responder", publicReply: "Oi", privateMessage: null, decidedAt: new Date(), instagramAccount: { instagramId: "ig1" } });
    state.drafts.updateMany.mockResolvedValue({ count: 1 });
    const response = await approve(req("/api/agent/drafts/d1/approve", { method: "POST", body: JSON.stringify({ publicReply: "Oi, tudo bem?" }) }), params("d1"));
    expect(response.status).toBe(200);
    expect(state.drafts.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: "d1", status: "AWAITING_REVIEW" },
      data: { status: "SENDING", action: "responder", publicReply: "Oi, tudo bem?" },
    });
    expect(state.add).toHaveBeenCalledWith("agent-send", { instagramAccountId: "ig1", draftId: "d1" }, expect.objectContaining({ attempts: 1 }));
  });

  it("does not approve a sent draft or an empty reply", async () => {
    state.drafts.findFirst.mockResolvedValue({ id: "d1", status: "SENT", action: "responder", publicReply: "Oi", decidedAt: new Date(), instagramAccount: { instagramId: "ig1" } });
    expect((await approve(req("/api/agent/drafts/d1/approve", { method: "POST" }), params("d1"))).status).toBe(409);
    state.drafts.findFirst.mockResolvedValue({ id: "d1", status: "AWAITING_REVIEW", action: "chamar_humano", publicReply: null, privateMessage: null, decidedAt: new Date(), instagramAccount: { instagramId: "ig1" } });
    expect((await approve(req("/api/agent/drafts/d1/approve", { method: "POST" }), params("d1"))).status).toBe(400);
    expect(state.add).not.toHaveBeenCalled();
  });

  it("discards a pending draft of the workspace", async () => {
    state.drafts.updateMany.mockResolvedValue({ count: 1 });
    const response = await discard(req("/api/agent/drafts/d1/discard", { method: "POST" }), params("d1"));
    expect(response.status).toBe(200);
    expect(state.drafts.updateMany.mock.calls[0][0].where).toMatchObject({ id: "d1", workspaceId: "ws" });
  });
});
