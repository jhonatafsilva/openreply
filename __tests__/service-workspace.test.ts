import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  keys: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
  context: vi.fn(), eval: vi.fn(),
}));
vi.mock("@/lib/db/client", () => ({ prisma: { serviceKey: state.keys } }));
vi.mock("@/lib/workspace-access", () => ({ getCurrentWorkspaceContext: state.context, canManageWorkspace: (role: string) => ["OWNER", "ADMIN"].includes(role) }));
vi.mock("ioredis", () => ({ default: class { status = "ready"; eval = state.eval; listenerCount() { return 1; } } }));

import { serviceWorkspace } from "../lib/integrations/service-workspace";
import { POST as createKey } from "../app/api/integrations/keys/route";

const token = `orp_${"a".repeat(43)}`;
const readKey = { id: "key", workspaceId: "workspace", scopes: ["campaigns:read"], expiresAt: new Date("2099-01-01"), revokedAt: null };
const withAuth = (extra: Record<string, string> = {}) =>
  new Request("https://example.test/api/automations", { headers: { authorization: `Bearer ${token}`, ...extra } });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  vi.stubEnv("NEXTAUTH_URL", "https://example.test");
  state.keys.findUnique.mockResolvedValue(readKey);
  state.keys.update.mockResolvedValue(readKey);
  state.keys.create.mockImplementation(async ({ data }) => ({ id: "new", name: data.name, scopes: data.scopes, expiresAt: data.expiresAt }));
  state.context.mockResolvedValue({ workspaceId: "workspace", role: "ADMIN" });
  state.eval.mockReset().mockResolvedValue(1);
});

describe("serviceWorkspace", () => {
  it("leaves session requests to the route", async () => {
    expect(await serviceWorkspace(new Request("https://example.test/api/automations"), "campaigns:write")).toBeUndefined();
    expect(state.keys.findUnique).not.toHaveBeenCalled();
  });

  it("returns the key's workspace when it has the scope", async () => {
    expect(await serviceWorkspace(withAuth(), "campaigns:read")).toEqual({ workspaceId: "workspace" });
  });

  it("refuses a read-only key on a write route", async () => {
    const result = await serviceWorkspace(withAuth(), "campaigns:write");
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(403);
  });

  it("refuses a malformed or unknown token", async () => {
    const bad = await serviceWorkspace(new Request("https://example.test/x", { headers: { authorization: "Bearer nope" } }), "campaigns:read");
    expect((bad as Response).status).toBe(401);
    state.keys.findUnique.mockResolvedValue(null);
    expect(((await serviceWorkspace(withAuth(), "campaigns:read")) as Response).status).toBe(401);
  });

  it("refuses a foreign Origin", async () => {
    const result = await serviceWorkspace(withAuth({ origin: "https://evil.test" }), "campaigns:read");
    expect((result as Response).status).toBe(403);
  });
});

describe("write keys", () => {
  it("always stores read beside write", async () => {
    const response = await createKey(new Request("https://example.test/api/integrations/keys", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Executor", scopes: ["campaigns:write"], days: 90 }),
    }));
    expect(response.status).toBe(201);
    expect(state.keys.create.mock.calls[0][0].data.scopes).toEqual(["campaigns:read", "campaigns:write"]);
  });
});
