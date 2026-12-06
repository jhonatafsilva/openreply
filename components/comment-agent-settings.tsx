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
  commentAgent: AgentState;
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(change: { enabled?: boolean; autoSend?: boolean; url?: string | null }) {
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
