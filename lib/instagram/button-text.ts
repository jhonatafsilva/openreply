/**
 * Meta caps the text of a button template at 640 characters. A blind
 * `slice(0, 640)` cut DMs mid-word (and dropped the call to action that sits
 * at the end). This fits the text at the last line break, sentence end or
 * space before the cap and marks the cut with an ellipsis.
 */
export const BUTTON_TEXT_LIMIT = 640;

export function fitButtonText(text: string, limit = BUTTON_TEXT_LIMIT): string {
  if (text.length <= limit) return text;
  const room = limit - 1; // keep one slot for "…"
  let head = text.slice(0, room);
  // Never leave half of a surrogate pair (emoji) at the end.
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  const floor = Math.floor(room * 0.6);
  const cut = [head.lastIndexOf("\n"), lastSentenceEnd(head), head.lastIndexOf(" ")]
    .find((i) => i >= floor);
  return `${(cut === undefined ? head : head.slice(0, cut)).trimEnd()}…`;
}

function lastSentenceEnd(text: string) {
  let found = -1;
  for (const m of text.matchAll(/[.!?](?=\s)/g)) found = (m.index ?? -1) + 1;
  return found;
}
