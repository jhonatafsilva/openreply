/**
 * "Mais valiosos primeiro" (jfs): order of review and of the paced send queue.
 *
 *   0. product request or pain/opportunity whose private reply is still within
 *      Instagram's 7 days — the reply expires, so the closest to expiring first
 *   1. product request, pain/opportunity
 *   2. care or health question
 *   3. everything else
 * Within groups 1-3, the most recent comment first.
 */

export const DIRECT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const SALES = new Set(["pedido_produto", "dor_oportunidade"]);
const QUESTIONS = new Set(["duvida_cuidado", "duvida_saude"]);

export type PriorityDraft = {
  category: string | null;
  action: string | null;
  commentCreatedAt: Date | string | null;
  createdAt: Date | string;
  privateReplySentAt?: Date | string | null;
};

const time = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : NaN);

/** When the comment was written (the arrival time when Instagram gave none). */
export function commentTime(d: PriorityDraft): number {
  const t = time(d.commentCreatedAt);
  return Number.isNaN(t) ? time(d.createdAt) : t;
}

/** When its private reply stops being possible. */
export function directDeadline(d: PriorityDraft): number {
  return commentTime(d) + DIRECT_WINDOW_MS;
}

/** A sale-related draft whose direct still has to go out before it expires. */
export function directIsUrgent(d: PriorityDraft, now = Date.now()): boolean {
  return (
    SALES.has(d.category ?? "") &&
    d.action === "responder_e_direct" &&
    !d.privateReplySentAt &&
    directDeadline(d) > now
  );
}

export function valueGroup(d: PriorityDraft, now = Date.now()): number {
  if (directIsUrgent(d, now)) return 0;
  if (SALES.has(d.category ?? "")) return 1;
  if (QUESTIONS.has(d.category ?? "")) return 2;
  return 3;
}

export function compareByValue(a: PriorityDraft, b: PriorityDraft, now = Date.now()): number {
  const group = valueGroup(a, now) - valueGroup(b, now);
  if (group !== 0) return group;
  if (valueGroup(a, now) === 0) return directDeadline(a) - directDeadline(b);
  return commentTime(b) - commentTime(a);
}

export function sortByValue<T extends PriorityDraft>(drafts: T[], now = Date.now()): T[] {
  return [...drafts].sort((a, b) => compareByValue(a, b, now));
}
