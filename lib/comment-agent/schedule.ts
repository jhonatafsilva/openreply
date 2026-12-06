/**
 * Sending hours and pacing of the comment agent (jfs).
 *
 * Everything the agent sends for an account goes out only inside its sending
 * hours ("HH:MM" to "HH:MM" in its timezone; from > until crosses midnight;
 * from == until means all day) and at most maxPerHour per rolling hour. Drafts
 * from the sweep of old comments are also spaced 3 to 6 minutes apart.
 */

import { directDeadline, sortByValue, type PriorityDraft } from "./priority";

export const BACKFILL_MIN_GAP_MS = 3 * 60_000;
export const BACKFILL_MAX_GAP_MS = 6 * 60_000;
/** Average spacing, used only to estimate when a queued draft goes out. */
export const BACKFILL_AVG_GAP_MS = (BACKFILL_MIN_GAP_MS + BACKFILL_MAX_GAP_MS) / 2;
const HOUR_MS = 60 * 60_000;

export const DEFAULT_SEND_FROM = "08:00";
export const DEFAULT_SEND_UNTIL = "21:00";
export const DEFAULT_TIMEZONE = "America/Sao_Paulo";
export const DEFAULT_MAX_PER_HOUR = 15;
export const MAX_PER_HOUR_LIMIT = 30;

export type SendWindow = { from: string; until: string; timezone: string };

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isValidHHMM(value: string): boolean {
  return HHMM.test(value);
}

export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

function minutesOf(hhmm: string): number {
  const m = hhmm.match(HHMM);
  if (!m) return 0;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Local minute of the day (0-1439) of an instant in a timezone. */
export function localMinute(at: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0) % 24;
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

export function isWithinWindow(at: Date, window: SendWindow): boolean {
  const from = minutesOf(window.from);
  const until = minutesOf(window.until);
  if (from === until) return true;
  const m = localMinute(at, window.timezone);
  return from < until ? m >= from && m < until : m >= from || m < until;
}

/** `at` when inside the window, otherwise the next opening (start of that minute). */
export function nextOpening(at: Date, window: SendWindow): Date {
  if (isWithinWindow(at, window)) return at;
  const m = localMinute(at, window.timezone);
  const delta = (minutesOf(window.from) - m + 1440) % 1440;
  const opening = new Date(at.getTime() + delta * 60_000);
  opening.setUTCSeconds(0, 0);
  return opening;
}

export function randomBackfillGap(random = Math.random): number {
  return BACKFILL_MIN_GAP_MS + Math.floor(random() * (BACKFILL_MAX_GAP_MS - BACKFILL_MIN_GAP_MS));
}

/** Earliest time a new send fits the hourly cap, given recent send times. */
export function capFreeAt(at: number, recentSends: number[], maxPerHour: number): number {
  const inHour = recentSends.filter((t) => t > at - HOUR_MS).sort((a, b) => a - b);
  if (inHour.length < maxPerHour) return at;
  return inHour[inHour.length - maxPerHour] + HOUR_MS;
}

export type QueuedDraft = PriorityDraft & { id: string; source: string };

export type QueueEstimate = { id: string; estimatedSendAt: string; directExpiresFirst: boolean };

/**
 * Estimated send time of each queued draft, in the order the pacer releases
 * them (value order). Approximate: the real backfill gap is drawn at random.
 */
export function estimateQueue({
  drafts,
  recentSends,
  lastSendAt,
  window,
  maxPerHour,
  now = Date.now(),
}: {
  drafts: QueuedDraft[];
  recentSends: number[];
  lastSendAt: number | null;
  window: SendWindow;
  maxPerHour: number;
  now?: number;
}): QueueEstimate[] {
  const sends = [...recentSends];
  let t = now;
  let lastBackfill = lastSendAt;
  const result: QueueEstimate[] = [];
  for (const draft of sortByValue(drafts, now)) {
    let at = t;
    if (draft.source === "backfill" && lastBackfill !== null) {
      at = Math.max(at, lastBackfill + (result.length ? BACKFILL_AVG_GAP_MS : BACKFILL_MIN_GAP_MS));
    }
    for (let i = 0; i < 4; i++) {
      const opened = nextOpening(new Date(at), window).getTime();
      const capped = capFreeAt(opened, sends, maxPerHour);
      if (capped === at) break;
      at = capped;
    }
    sends.push(at);
    if (draft.source === "backfill") lastBackfill = at;
    t = at;
    result.push({
      id: draft.id,
      estimatedSendAt: new Date(at).toISOString(),
      directExpiresFirst: draft.action === "responder_e_direct" && !draft.privateReplySentAt && directDeadline(draft) <= at,
    });
  }
  return result;
}
