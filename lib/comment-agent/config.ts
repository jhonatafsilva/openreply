/**
 * Comment agent routing (jfs), configured only by environment:
 *
 *   COMMENT_AGENT_ROUTES={"shihtzu.app":"https://api.shihtzu.app/webhooks/comentarios-instagram"}
 *   COMMENT_AGENT_SECRET=<shared secret sent as x-agente-segredo>
 *
 * Keys are Instagram usernames (case-insensitive, without "@"). An account with
 * no route, or a deployment without the secret, keeps the feature off and the
 * comment pipeline unchanged.
 */

/** Instagram username as configured: no spaces, no leading "@", lowercase. */
export function normalizeUsername(username: string): string {
  return username.trim().replace(/^@/, "").trim().toLowerCase();
}

let cache: { raw: string | undefined; routes: Map<string, string> } | null = null;

function routes(): Map<string, string> {
  const raw = process.env.COMMENT_AGENT_ROUTES;
  if (cache && cache.raw === raw) return cache.routes;
  const map = new Map<string, string>();
  if (raw?.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [username, url] of Object.entries(parsed)) {
          if (typeof url !== "string") continue;
          try {
            const u = new URL(url);
            if (u.protocol !== "https:" && u.protocol !== "http:") continue;
            map.set(normalizeUsername(username), u.toString());
          } catch {
            // Invalid URL: that account stays off.
          }
        }
      }
    } catch {
      console.error("[Comment agent] COMMENT_AGENT_ROUTES is not valid JSON; the agent stays off");
    }
  }
  cache = { raw, routes: map };
  return map;
}

export function commentAgentSecret(): string | null {
  return process.env.COMMENT_AGENT_SECRET?.trim() || null;
}

/**
 * COMMENT_AGENT_AUTO_SEND: comma-separated Instagram usernames whose drafts go
 * out without review when the agent marks them envioAutomatico. Empty: none.
 */
export function autoSendAllowedFor(username: string | null | undefined): boolean {
  if (!username) return false;
  const wanted = normalizeUsername(username);
  return (process.env.COMMENT_AGENT_AUTO_SEND ?? "")
    .split(",")
    .map(normalizeUsername)
    .some((u) => u !== "" && u === wanted);
}

/** True when at least one account has an agent route and the secret is set. */
export function commentAgentEnabled(): boolean {
  return Boolean(commentAgentSecret()) && routes().size > 0;
}

/** Agent URL for an Instagram username, or null when the agent is off for it. */
export function agentRouteFor(username: string | null | undefined): string | null {
  if (!username || !commentAgentSecret()) return null;
  return routes().get(normalizeUsername(username)) ?? null;
}
