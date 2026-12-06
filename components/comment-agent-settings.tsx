"use client";

/**
 * Settings › Agente de comentários (jfs): per Instagram account, whether its
 * comments go to the brand's agent ("cérebro"), whether answers the agent's
 * judge approved go out alone, and the agent's address.
 */

import { useCallback, useEffect, useState } from "react";

type AgentState = {
  enabled: boolean;
  autoSend: boolean;
  backfill: boolean;
  sendFrom: string;
  sendUntil: string;
  timezone: string;
  maxPerHour: number;
  url: string | null;
  source: "settings" | "env" | "off";
  envUrl: string | null;
};

type Account = {
  id: string;
  username: string;
  commentAgentEnabled: boolean;
  commentAgentAutoSend: boolean;
  commentAgentUrl: string | null;
  commentAgentConfiguredAt: string | null;
  commentAgentBackfillEnabled: boolean;
  commentAgentSendFrom: string;
  commentAgentSendUntil: string;
  commentAgentTimezone: string;
  commentAgentMaxPerHour: number;
  commentAgent: AgentState;
};

type BackfillResult = {
  posts: number;
  commentsSeen: number;
  draftsCreated: number;
  skipped: { own: number; replied: number; drafted: number; campaign: number };
  limitReached: boolean;
  stoppedByRateLimit: boolean;
  errors: string[];
};

type Change = {
  enabled?: boolean;
  autoSend?: boolean;
  backfill?: boolean;
  url?: string | null;
  sendFrom?: string;
  sendUntil?: string;
  maxPerHour?: number;
};

function Switch({ checked, disabled, onChange, label }: {
  checked: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-40 ${
        checked ? "bg-accent" : "bg-border"
      }`}
    >
      <span
        className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${
          checked ? "translate-x-5" : "translate-x-0.5"
        }`}
      />
    </button>
  );
}

function AccountAgent({ account, canManage, secretConfigured, onSaved }: {
  account: Account;
  canManage: boolean;
  secretConfigured: boolean;
  onSaved: (account: Account) => void;
}) {
  const configured = Boolean(account.commentAgentConfiguredAt);
  // Before anyone touches it, the switches show what the env applies.
  const on = configured ? account.commentAgentEnabled : account.commentAgent.enabled;
  const autoSend = configured ? account.commentAgentAutoSend : account.commentAgent.autoSend;
  const [url, setUrl] = useState(account.commentAgentUrl ?? "");
  const [sendFrom, setSendFrom] = useState(account.commentAgentSendFrom);
  const [sendUntil, setSendUntil] = useState(account.commentAgentSendUntil);
  const [maxPerHour, setMaxPerHour] = useState(String(account.commentAgentMaxPerHour));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sweep, setSweep] = useState<BackfillResult | null>(null);

  async function sweepNow() {
    if (!account.commentAgentBackfillEnabled && !window.confirm(
      "“Percorrer comentários sem resposta” está desligado. Fazer uma varredura única agora? Os aprovados saem devagar, no horário e no limite por hora."
    )) return;
    setBusy(true);
    setError(null);
    setSweep(null);
    try {
      const response = await fetch(`/api/instagram/accounts/${encodeURIComponent(account.id)}/comment-agent/backfill`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(account.commentAgentBackfillEnabled ? {} : { confirm: true }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setSweep(data.data);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function save(change: Change) {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/instagram/accounts/${encodeURIComponent(account.id)}/comment-agent`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      onSaved({ ...account, ...data.data });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const missing = on && !account.commentAgent.enabled
    ? !account.commentAgent.url
      ? "Falta o endereço do cérebro da marca."
      : !secretConfigured
        ? "Falta o segredo no servidor (COMMENT_AGENT_SECRET)."
        : null
    : null;

  return (
    <div className="space-y-4 rounded border border-border bg-surface/70 p-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-semibold text-foreground">@{account.username}</p>
        <span className={`text-xs ${account.commentAgent.enabled ? "text-success" : "text-muted"}`}>
          {account.commentAgent.enabled
            ? account.commentAgent.source === "env" ? "Ligado (pela configuração do servidor)" : "Ligado"
            : "Desligado"}
        </span>
      </div>

      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="text-sm font-medium text-foreground">Agente de comentários</p>
          <p className="mt-0.5 text-xs text-muted">Cada comentário que nenhuma campanha respondeu vai para o cérebro da marca.</p>
        </div>
        <Switch label="Agente de comentários" checked={on} disabled={!canManage || busy} onChange={(v) => void save({ enabled: v })} />
      </div>

      <div className="flex items-center justify-between gap-3">
        <div>
          <p className={`text-sm font-medium ${on ? "text-foreground" : "text-muted"}`}>Enviar sozinho quando o juiz aprovar</p>
          <p className="mt-0.5 text-xs text-muted">
            O juiz confere segurança, fato, voz e venda. Saúde, crítica e o que ele reprovar sempre esperam você.
          </p>
        </div>
        <Switch
          label="Enviar sozinho quando o juiz aprovar"
          checked={on && autoSend}
          disabled={!canManage || busy || !on}
          onChange={(v) => void save({ autoSend: v })}
        />
      </div>

      <div className="flex items-center justify-between gap-3">
        <div>
          <p className={`text-sm font-medium ${on ? "text-foreground" : "text-muted"}`}>Percorrer comentários sem resposta</p>
          <p className="mt-0.5 text-xs text-muted">
            Procura comentários antigos que ficaram sem resposta. Sai devagar, no máximo {account.commentAgent.maxPerHour} por hora, os mais valiosos primeiro.
          </p>
        </div>
        <Switch
          label="Percorrer comentários sem resposta"
          checked={on && account.commentAgentBackfillEnabled}
          disabled={!canManage || busy || !on}
          onChange={(v) => void save({ backfill: v })}
        />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          disabled={!canManage || busy || !on}
          onClick={() => void sweepNow()}
          className="rounded border border-border px-3 py-2 text-sm disabled:opacity-50"
        >
          {busy ? "Varrendo…" : "Varrer agora"}
        </button>
        {sweep && (
          <p className="text-xs text-muted">
            {sweep.posts} posts e {sweep.commentsSeen} comentários vistos, {sweep.draftsCreated} rascunhos criados
            {` (pulados: ${sweep.skipped.replied} já respondidos, ${sweep.skipped.drafted} já com rascunho, ${sweep.skipped.campaign} de campanha)`}
            {sweep.limitReached && ". Parou no limite de 200; o resto entra na próxima passada"}
            {sweep.stoppedByRateLimit && ". O Instagram pediu uma pausa; o resto entra na próxima passada"}.
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-foreground">Enviar só entre</span>
        <input type="time" aria-label="Início do horário de envio" disabled={!canManage || busy} value={sendFrom} onChange={(e) => setSendFrom(e.target.value)} className="rounded border border-border bg-transparent p-1" />
        <span className="text-foreground">e</span>
        <input type="time" aria-label="Fim do horário de envio" disabled={!canManage || busy} value={sendUntil} onChange={(e) => setSendUntil(e.target.value)} className="rounded border border-border bg-transparent p-1" />
        <span className="text-foreground">· No máximo</span>
        <input
          type="number"
          min={1}
          max={30}
          aria-label="Máximo de envios por hora"
          disabled={!canManage || busy}
          value={maxPerHour}
          onChange={(e) => setMaxPerHour(e.target.value)}
          className="w-16 rounded border border-border bg-transparent p-1"
        />
        <span className="text-foreground">por hora</span>
        <button
          type="button"
          disabled={
            !canManage ||
            busy ||
            (sendFrom === account.commentAgentSendFrom && sendUntil === account.commentAgentSendUntil && maxPerHour === String(account.commentAgentMaxPerHour))
          }
          onClick={() => void save({ sendFrom, sendUntil, maxPerHour: Number(maxPerHour) })}
          className="rounded border border-border px-3 py-1 text-sm disabled:opacity-50"
        >
          Salvar
        </button>
        <span className="w-full text-xs text-muted">
          Vale para tudo o que o agente envia ({account.commentAgentTimezone}). Fora do horário, espera na fila e sai na abertura.
        </span>
      </div>

      <label className="block text-sm">
        <span className="font-medium text-foreground">Endereço do cérebro da marca</span>
        <div className="mt-1 flex gap-2">
          <input
            type="url"
            inputMode="url"
            disabled={!canManage || busy}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder={account.commentAgent.envUrl ?? "https://"}
            className="w-full rounded border border-border bg-transparent p-2"
          />
          <button
            type="button"
            disabled={!canManage || busy || url.trim() === (account.commentAgentUrl ?? "")}
            onClick={() => void save({ url: url.trim() || null })}
            className="rounded border border-border px-3 py-2 text-sm disabled:opacity-50"
          >
            Salvar
          </button>
        </div>
        {account.commentAgent.envUrl && (
          <span className="mt-1 block text-xs text-muted">Vazio usa o endereço configurado no servidor.</span>
        )}
      </label>

      {missing && <p className="text-xs text-warning">{missing}</p>}
      {error && <p className="text-xs text-error">{error}</p>}
    </div>
  );
}

export function CommentAgentSettings({ canManage }: { canManage: boolean }) {
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [secretConfigured, setSecretConfigured] = useState(false);

  const load = useCallback(async () => {
    const response = await fetch("/api/instagram/accounts");
    const payload = await response.json();
    if (payload.success) {
      setAccounts(payload.data.instagramAccounts);
      setSecretConfigured(Boolean(payload.data.commentAgentSecretConfigured));
    }
  }, []);

  useEffect(() => {
    void Promise.resolve().then(load);
  }, [load]);

  if (!accounts || accounts.length === 0) return null;

  return (
    <section className="panel rounded p-4 sm:p-6 space-y-4">
      <div>
        <h2 className="text-base font-semibold">Agente de comentários</h2>
        <p className="mt-1 text-sm text-muted">
          Segredo no servidor: {secretConfigured ? "configurado" : "não configurado"}.
          {!canManage && " Só donos e admins mudam estas opções."}
        </p>
      </div>
      {accounts.map((account) => (
        <AccountAgent
          key={account.id}
          account={account}
          canManage={canManage}
          secretConfigured={secretConfigured}
          onSaved={(saved) => setAccounts((list) => list?.map((a) => (a.id === saved.id ? saved : a)) ?? null)}
        />
      ))}
    </section>
  );
}
