/**
 * The agent's reason starts with its judge's verdict, e.g. "Juiz: aprovado (voz
 * 0.85). Dúvida de banho com base na aula." or "Juiz reprovou (tom). ...".
 * Splits it off so the review page can highlight it.
 */
export function splitJudgeVerdict(reason: string | null | undefined): { verdict: string | null; rest: string } {
  const text = (reason ?? "").trim();
  const match = text.match(/^(Juiz\b[^(.]*(?:\([^)]*\))?\.?)\s*/);
  if (!match) return { verdict: null, rest: text };
  return { verdict: match[1].trim(), rest: text.slice(match[0].length).trim() };
}
