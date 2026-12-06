import {
  DEFAULT_MAX_PER_HOUR,
  DEFAULT_SEND_FROM,
  DEFAULT_SEND_UNTIL,
  DEFAULT_TIMEZONE,
  MAX_PER_HOUR_LIMIT,
} from "./schedule";

/**
 * Comment agent (jfs): which accounts send their comments to an agent, where,
 * and whether approved answers go out alone.
 *
 * Per account, in Settings (InstagramAccount.commentAgent*), with the
 * environment as the fallback:
 *
 *   COMMENT_AGENT_SECRET=<shared secret sent as x-agente-segredo>   (required)
 *   COMMENT_AGENT_ROUTES={"shihtzu.app":"https://.../webhooks/comentarios-instagram"}
 *   COMMENT_AGENT_AUTO_SEND=shihtzu.app,other.account               (optional)
 *
 * While commentAgentConfiguredAt is null nobody touched the account in
 * Settings and the env decides (an account in COMMENT_AGENT_ROUTES is on).
 * Once set, the switches decide; the URL falls back to the env route.
 * Usernames are case-insensitive, without "@".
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

/** COMMENT_AGENT_ROUTES URL for a username, or null. */
export function envRouteFor(username: string | null | undefined): string | null {
  if (!username) return null;
  return routes().get(normalizeUsername(username)) ?? null;
}

/** HTTPS URL accepted as an agent address. */
export function isValidAgentUrl(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

export type CommentAgentAccountSettings = {
  username: string;
  commentAgentEnabled: boolean;
  commentAgentAutoSend: boolean;
  commentAgentUrl: string | null;
  commentAgentConfiguredAt: Date | null;
  commentAgentBackfillEnabled?: boolean;
  commentAgentSendFrom?: string;
  commentAgentSendUntil?: string;
  commentAgentTimezone?: string;
  commentAgentMaxPerHour?: number;
};

/** Every InstagramAccount column the comment agent reads. */
export const COMMENT_AGENT_ACCOUNT_SELECT = {
  id: true,
  username: true,
  instagramId: true,
  commentAgentEnabled: true,
  commentAgentAutoSend: true,
  commentAgentUrl: true,
  commentAgentConfiguredAt: true,
  commentAgentBackfillEnabled: true,
  commentAgentBackfillNextAt: true,
  commentAgentSendFrom: true,
  commentAgentSendUntil: true,
  commentAgentTimezone: true,
  commentAgentMaxPerHour: true,
} as const;

export type EffectiveCommentAgent = {
  enabled: boolean;
  autoSend: boolean;
  /** "Percorrer comentários sem resposta": sweep and release queued old comments. */
  backfill: boolean;
  url: string | null;
  source: "settings" | "env" | "off";
  sendFrom: string;
  sendUntil: string;
  timezone: string;
  maxPerHour: number;
};

/** Sending hours of an account, with the defaults for missing values. */
export function sendWindowOf(account: CommentAgentAccountSettings) {
  return {
    from: account.commentAgentSendFrom || DEFAULT_SEND_FROM,
    until: account.commentAgentSendUntil || DEFAULT_SEND_UNTIL,
    timezone: account.commentAgentTimezone || DEFAULT_TIMEZONE,
  };
}

export function maxPerHourOf(account: CommentAgentAccountSettings): number {
  const n = account.commentAgentMaxPerHour ?? DEFAULT_MAX_PER_HOUR;
  return Math.min(MAX_PER_HOUR_LIMIT, Math.max(1, Math.round(n)));
}

/** What actually applies to an account: Settings when touched, else the env. */
export function effectiveCommentAgent(account: CommentAgentAccountSettings): EffectiveCommentAgent {
  const secret = Boolean(commentAgentSecret());
  const envUrl = envRouteFor(account.username);
  const fromSettings = Boolean(account.commentAgentConfiguredAt) || account.commentAgentEnabled;
  const url = (fromSettings ? account.commentAgentUrl || envUrl : envUrl) ?? null;
  const switchedOn = fromSettings ? account.commentAgentEnabled : Boolean(envUrl);
  const enabled = switchedOn && Boolean(url) && secret;
  const window = sendWindowOf(account);
  return {
    enabled,
    autoSend: enabled && (account.commentAgentAutoSend || autoSendAllowedFor(account.username)),
    backfill: enabled && Boolean(account.commentAgentBackfillEnabled),
    url,
    source: enabled ? (fromSettings ? "settings" : "env") : "off",
    sendFrom: window.from,
    sendUntil: window.until,
    timezone: window.timezone,
    maxPerHour: maxPerHourOf(account),
  };
}
