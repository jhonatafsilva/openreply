import { z } from "zod";

/**
 * Contract with the external comment agent (jfs).
 *
 * OpenReply sends every comment no campaign handled to the agent configured for
 * the Instagram account (COMMENT_AGENT_ROUTES) and stores its decision as a
 * draft. Nothing is sent before a human approves it.
 */

export const AGENT_ACTIONS = [
  "responder",
  "responder_e_direct",
  "ocultar",
  "ignorar",
  "chamar_humano",
] as const;
export type AgentAction = (typeof AGENT_ACTIONS)[number];

export interface AgentRequest {
  comentario: {
    id: string;
    texto: string;
    autor: { id: string; nome: string | null };
    respostaA: string | null;
    /** ISO time the comment was written (arrival time for new comments). */
    criadoEm: string;
  };
  post: { id: string; legenda: string | null; link: string | null };
  conta: { id: string; username: string };
}

const text = z.string().trim().max(2000);

export const agentDecisionSchema = z
  .object({
    acao: z.enum(AGENT_ACTIONS),
    respostaPublica: text.nullish(),
    mensagemDireta: text.nullish(),
    categoria: z.string().trim().min(1).max(60),
    confianca: z.number().min(0).max(1),
    motivo: z.string().trim().max(500).nullish(),
    fontes: z.array(z.string().trim().min(1).max(80)).max(20).nullish(),
    // The agent's judge approved this answer to go out without human review.
    // Honoured only for accounts in COMMENT_AGENT_AUTO_SEND (see shouldAutoSend).
    envioAutomatico: z.boolean().nullish(),
  })
  .superRefine((d, ctx) => {
    if ((d.acao === "responder" || d.acao === "responder_e_direct") && !d.respostaPublica) {
      ctx.addIssue({ code: "custom", path: ["respostaPublica"], message: "respostaPublica é obrigatória para responder" });
    }
    if (d.acao === "responder_e_direct" && !d.mensagemDireta) {
      ctx.addIssue({ code: "custom", path: ["mensagemDireta"], message: "mensagemDireta é obrigatória em responder_e_direct" });
    }
  });

export type AgentDecision = z.infer<typeof agentDecisionSchema>;

/** Parses the agent's answer; throws an Error with a short, readable message. */
export function parseAgentDecision(body: unknown): AgentDecision {
  const parsed = agentDecisionSchema.safeParse(body);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join(".") || "corpo"}: ${i.message}`)
      .join("; ");
    throw new Error(`Resposta inválida do agente: ${issues}`);
  }
  return parsed.data;
}

/** True when a public reply tells the person a direct message was sent. */
export function announcesDirect(publicReply: string | null | undefined) {
  return !!publicReply && /\b(direct|dm|inbox)\b|solicita[çc](ão|ões) de mensagem/i.test(publicReply);
}

/** Draft fields to store from a decision. */
export function decisionToDraft(decision: AgentDecision) {
  const replies = decision.acao === "responder" || decision.acao === "responder_e_direct" || decision.acao === "chamar_humano";
  return {
    action: decision.acao,
    publicReply: replies ? decision.respostaPublica || null : null,
    // Kept on "chamar_humano" too: the agent wrote a direct before escalating, and the public reply may announce it.
    privateMessage: decision.acao === "responder_e_direct" || decision.acao === "chamar_humano" ? decision.mensagemDireta || null : null,
    category: decision.categoria,
    confidence: decision.confianca,
    reason: decision.motivo || null,
    sources: decision.fontes ?? [],
    status: decision.acao === "ignorar" ? ("IGNORED" as const) : ("AWAITING_REVIEW" as const),
  };
}

/** Actions that may go out without human review. Hiding and escalation never do. */
const AUTO_SEND_ACTIONS: readonly AgentAction[] = ["responder", "responder_e_direct"];

/** True when the decision may be sent without review for an account on the auto-send list. */
export function shouldAutoSend(decision: AgentDecision, accountAllowed: boolean): boolean {
  return accountAllowed && decision.envioAutomatico === true && AUTO_SEND_ACTIONS.includes(decision.acao);
}
