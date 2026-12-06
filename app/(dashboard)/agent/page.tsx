"use client";

/**
 * Comment agent drafts (jfs): what the agent suggests for each comment no
 * campaign handled. Nothing goes out before someone approves it here (or
 * through the API with a campaigns:write key).
 */

import { useCallback, useEffect, useState } from "react";
import { splitJudgeVerdict } from "@/lib/comment-agent/verdict";

type Draft = {
  id: string;
  username: string;
  commentId: string;
  commentText: string;
  commenterName: string | null;
  postCaption: string | null;
  postPermalink: string | null;
  status: string;
  action: string | null;
  publicReply: string | null;
  privateMessage: string | null;
  category: string | null;
  confidence: number | null;
  reason: string | null;
  error: string | null;
  autoApproved: boolean;
  autoEligible: boolean;
  source: string;
  commentCreatedAt: string | null;
  dispatchedAt: string | null;
  directSkippedReason: string | null;
  queue: { estimatedSendAt: string | null; directExpiresFirst: boolean; paused: boolean } | null;
  createdAt: string;
};

const FILTERS: { value: string; label: string }[] = [
  { value: "AWAITING_REVIEW", label: "Para revisar" },
  { value: "value", label: "Mais valiosos primeiro" },
  { value: "queue", label: "Na fila de envio" },
  { value: "eligible", label: "O juiz deixaria sair sozinho" },
  { value: "FAILED", label: "Com erro" },
  { value: "SENT", label: "Enviados" },
  { value: "auto", label: "Enviados automaticamente" },
  { value: "IGNORED", label: "Ignorados pelo agente" },
  { value: "DISCARDED", label: "Descartados" },
  { value: "all", label: "Todos" },
];

const ACTION_LABEL: Record<string, string> = {
  responder: "Responder",
  responder_e_direct: "Responder e mandar direct",
  ocultar: "Ocultar comentário",
  ignorar: "Ignorar",
  chamar_humano: "Precisa de você",
};

function DraftCard({ draft, busy, onAction }: {
  draft: Draft;
  busy: boolean;
  onAction: (id: string, kind: "approve" | "discard" | "retry", body?: object) => void;
}) {
  const [publicReply, setPublicReply] = useState(draft.publicReply ?? "");
  const [privateMessage, setPrivateMessage] = useState(draft.privateMessage ?? "");
  const reviewable = draft.status === "AWAITING_REVIEW";
  const human = draft.action === "chamar_humano";
  const { verdict, rest } = splitJudgeVerdict(draft.reason);

  return (
    <article className={`space-y-3 rounded border p-4 ${human ? "border-amber-500" : "border-border"}`}>
      <header className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted">
        <span>
          @{draft.username} · {new Date(draft.commentCreatedAt ?? draft.createdAt).toLocaleString("pt-BR")}
          {draft.source === "backfill" && " · comentário antigo"}
          {draft.postPermalink && (
            <> · <a className="underline" href={draft.postPermalink} target="_blank" rel="noreferrer">ver post</a></>
          )}
        </span>
        <span>
          {reviewable && draft.autoEligible && (
            <span className="mr-2 rounded border border-emerald-500 px-2 py-0.5 text-xs text-emerald-600">o juiz deixaria sair sozinho</span>
          )}
          {draft.autoApproved && (
            <span className="mr-2 rounded border border-accent px-2 py-0.5 text-xs text-accent">enviado automaticamente</span>
          )}
          {ACTION_LABEL[draft.action ?? ""] ?? draft.status}
          {draft.confidence !== null && ` · ${Math.round(draft.confidence * 100)}%`}
          {draft.category && ` · ${draft.category}`}
        </span>
      </header>
      {draft.postCaption && <p className="line-clamp-2 text-sm text-muted">Post: {draft.postCaption}</p>}
      <p>
        <strong>{draft.commenterName ? `@${draft.commenterName}` : "Comentário"}:</strong> {draft.commentText}
      </p>
      {(verdict || rest) && (
        <p className="text-sm text-muted">
          {verdict && (
            <strong className={`mr-1 ${/reprov/i.test(verdict) ? "text-red-500" : "text-emerald-600"}`}>{verdict}</strong>
          )}
          {rest && <>Motivo do agente: {rest}</>}
        </p>
      )}
      {draft.error && <p className="text-sm text-red-500">Erro: {draft.error}</p>}
      {draft.directSkippedReason && <p className="text-sm text-amber-600">{draft.directSkippedReason}</p>}
      {draft.status === "SENDING" && !draft.dispatchedAt && draft.queue && (
        <p className="text-sm text-muted">
          {draft.queue.paused
            ? draft.source === "backfill"
              ? "Na fila, parado: “Percorrer comentários sem resposta” está desligado."
              : "Na fila, parado: o agente está desligado."
            : draft.queue.estimatedSendAt
              ? `Na fila, sai por volta de ${new Date(draft.queue.estimatedSendAt).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}.`
              : "Na fila."}
          {draft.queue.directExpiresFirst && (
            <span className="ml-1 text-amber-600">O direct vence antes disso: sai só a resposta pública.</span>
          )}
        </p>
      )}

      {draft.action !== "ocultar" && draft.action !== "ignorar" && (
        <label className="block text-sm">
          Resposta pública
          <textarea
            disabled={!reviewable || busy}
            value={publicReply}
            onChange={(e) => setPublicReply(e.target.value)}
            rows={3}
            className="mt-1 w-full rounded border border-border bg-transparent p-2"
          />
        </label>
      )}
      {(draft.action === "responder_e_direct" || privateMessage) && (
        <label className="block text-sm">
          Direct (um por comentário)
          <textarea
            disabled={!reviewable || busy}
            value={privateMessage}
            onChange={(e) => setPrivateMessage(e.target.value)}
            rows={3}
            className="mt-1 w-full rounded border border-border bg-transparent p-2"
          />
        </label>
      )}

      <div className="flex flex-wrap gap-3">
        {reviewable && (
          <button
            disabled={busy}
            onClick={() =>
              onAction(draft.id, "approve", {
                ...(draft.action === "ocultar" ? {} : { publicReply: publicReply.trim() || null }),
                ...(privateMessage.trim() ? { privateMessage: privateMessage.trim() } : {}),
              })
            }
            className="rounded bg-accent px-4 py-2 text-white disabled:opacity-50"
          >
            {draft.action === "ocultar" ? "Aprovar e ocultar" : "Aprovar e enviar"}
          </button>
        )}
        {reviewable && (
          <button disabled={busy} onClick={() => onAction(draft.id, "retry")} className="rounded border border-border px-4 py-2 disabled:opacity-50">
            Gerar de novo
          </button>
        )}
        {draft.status === "FAILED" && (
          <button disabled={busy} onClick={() => onAction(draft.id, "retry")} className="rounded border border-border px-4 py-2 disabled:opacity-50">
            Tentar de novo
          </button>
        )}
        {["AWAITING_REVIEW", "FAILED", "IGNORED", "PENDING"].includes(draft.status) && (
          <button disabled={busy} onClick={() => onAction(draft.id, "discard")} className="px-4 py-2 text-red-500 disabled:opacity-50">
            Descartar
          </button>
        )}
      </div>
    </article>
  );
}

export default function AgentPage() {
  const [filter, setFilter] = useState("AWAITING_REVIEW");
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const query =
        filter === "auto"
          ? "status=all&auto=1"
          : filter === "eligible"
            ? "status=AWAITING_REVIEW&eligible=1"
            : filter === "value"
              ? "status=AWAITING_REVIEW&order=value"
              : filter === "queue"
                ? "queue=1&order=value"
                : `status=${filter}`;
      const response = await fetch(`/api/agent/drafts?${query}&limit=100`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setDrafts(data.data.drafts);
    } catch (error) {
      setNotice((error as Error).message);
    } finally {
      setLoading(false);
    }
  }, [filter]);

  useEffect(() => {
    void Promise.resolve().then(load);
  }, [load]);

  async function act(id: string, kind: "approve" | "discard" | "retry", body?: object) {
    setBusy(id);
    setNotice("");
    try {
      const response = await fetch(`/api/agent/drafts/${encodeURIComponent(id)}/${kind}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setNotice(kind === "approve" ? "Aprovado: entrou na fila de envio." : kind === "discard" ? "Descartado." : "Pedindo uma resposta nova ao agente.");
      await load();
    } catch (error) {
      setNotice((error as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6 p-6">
      <h1 className="text-2xl font-semibold">Agente de comentários</h1>
      <p className="text-muted">
        O que o agente sugere para cada comentário que nenhuma campanha respondeu. Nada é enviado sem a sua aprovação.
      </p>
      <div className="flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <button
            key={f.value}
            onClick={() => setFilter(f.value)}
            className={`rounded border px-3 py-1 text-sm ${filter === f.value ? "border-accent text-accent" : "border-border"}`}
          >
            {f.label}
          </button>
        ))}
        <button onClick={() => void load()} className="ml-auto text-sm underline">Atualizar</button>
      </div>
      {notice && <p role="status">{notice}</p>}
      {loading ? (
        <p className="text-muted">Carregando…</p>
      ) : drafts.length === 0 ? (
        <p className="text-muted">Nada aqui por enquanto.</p>
      ) : (
        <section className="space-y-4">
          {drafts.map((d) => (
            <DraftCard key={`${d.id}:${d.status}`} draft={d} busy={busy === d.id} onAction={act} />
          ))}
        </section>
      )}
    </div>
  );
}
