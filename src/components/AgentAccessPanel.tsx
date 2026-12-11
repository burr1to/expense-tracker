"use client";

import { Modal, PasswordInput } from "@mantine/core";
import { ArrowsClockwise, Key, PencilSimple, Plus, PlugsConnected, ShieldCheck, Trash } from "@phosphor-icons/react";
import { useCallback, useEffect, useState } from "react";
import { accessSummary, connectionState, grantsWrite, MAX_ACTIVE_TOKENS } from "../lib/agent-access";
import { mcpUrl } from "../lib/agent-setup-snippets";
import { readResponse, responseMessage, toUserMessage } from "../lib/user-messages";
import { AgentTokenForm, type TokenConnection } from "./AgentTokenForm";
import { AgentTokenReveal, CopyButton } from "./AgentTokenReveal";
import { ButtonSpinner } from "./ButtonSpinner";
import { FormError } from "./FormError";

export interface Connection {
  id: string;
  kind: "oauth" | "token";
  name: string;
  scopes: string[];
  verified: boolean;
  tokenHint: string | null;
  connectedAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

type Confirm = { action: "remove" | "rotate"; connection: Connection } | null;

const dateLabel = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" }).format(new Date(iso));

function expiryText(connection: Connection) {
  const state = connectionState(connection.expiresAt);
  if (!connection.expiresAt) return connection.kind === "token" ? "never expires" : null;
  if (state === "expired") return `expired ${dateLabel(connection.expiresAt)}`;
  return `${state === "expiring" ? "expires soon, " : "expires "}${dateLabel(connection.expiresAt)}`;
}

/**
 * Settings → Security → Agent access: every app and personal token that can reach the ledger
 * through MCP, with the server URL, token creation, editing, replacing and removal.
 */
export function AgentAccessPanel({ disabled = false }: { disabled?: boolean }) {
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [origin, setOrigin] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<TokenConnection | null>(null);
  const [revealed, setRevealed] = useState<{ token: string; name: string; rotated: boolean } | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [confirmPassword, setConfirmPassword] = useState("");
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  useEffect(() => { setOrigin(window.location.origin); }, []);
  const url = origin ? mcpUrl(origin) : "";

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/agent-access", { credentials: "same-origin", cache: "no-store" });
      const parsed = await readResponse<{ connections?: Connection[] }>(response);
      if (!parsed.ok || !parsed.body?.connections) throw new Error(responseMessage(parsed, "Could not load agent access."));
      setConnections(parsed.body.connections);
      setError(null);
    } catch (caught) {
      setError(toUserMessage(caught, null, "Could not load agent access."));
    }
  }, []);

  useEffect(() => { if (!disabled) void load(); }, [disabled, load]);

  const upsert = (connection: Connection) => setConnections((current) => {
    const list = current ?? [];
    return list.some((item) => item.id === connection.id) ? list.map((item) => item.id === connection.id ? connection : item) : [...list, connection];
  });

  const activeTokens = connections?.filter((item) => item.kind === "token" && connectionState(item.expiresAt) !== "expired").length ?? 0;
  const atCap = activeTokens >= MAX_ACTIVE_TOKENS;

  const closeConfirm = () => { if (!working) { setConfirm(null); setConfirmPassword(""); setConfirmError(null); } };
  const rotateNeedsPassword = confirm?.action === "rotate" && grantsWrite(confirm.connection.scopes);

  const runConfirm = async () => {
    if (!confirm || working) return;
    if (rotateNeedsPassword && !confirmPassword) { setConfirmError("Enter your password to replace a token with writing access."); return; }
    setWorking(true); setConfirmError(null);
    const { action, connection } = confirm;
    try {
      if (action === "remove") {
        const response = await fetch("/api/agent-access", { method: "DELETE", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: connection.id }) });
        const parsed = await readResponse(response);
        if (!parsed.ok && parsed.status !== 404) throw new Error(responseMessage(parsed, "Could not remove access."));
        setConnections((current) => current?.filter((item) => item.id !== connection.id) ?? null);
      } else {
        const response = await fetch(`/api/agent-access/tokens/${encodeURIComponent(connection.id)}/rotate`, {
          method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(rotateNeedsPassword ? { password: confirmPassword } : {}),
        });
        const parsed = await readResponse<{ token?: string; connection?: Connection }>(response);
        if (!parsed.ok || !parsed.body?.token) throw new Error(responseMessage(parsed, "Could not replace the token."));
        if (parsed.body.connection) upsert(parsed.body.connection);
        setRevealed({ token: parsed.body.token, name: connection.name, rotated: true });
      }
      setConfirm(null); setConfirmPassword("");
    } catch (caught) {
      setConfirmError(toUserMessage(caught, null, action === "remove" ? "Could not remove access." : "Could not replace the token."));
    } finally {
      setWorking(false);
    }
  };

  return (
    <article className="settings-panel agent-access">
      <div className="settings-title"><span className="settings-icon"><PlugsConnected size={23} /></span><div><h2>Agent access</h2><p>Let AI agents read your ledger or help keep it, through MCP. Removing access stops an agent on its next request.</p></div></div>
      {disabled ? <p className="connected-apps-empty">Sign in to your own ledger to give agents access.</p> : <>
        <div className="agent-server">
          <span className="agent-server-label">MCP server URL</span>
          <div className="agent-server-row"><code>{url || "…"}</code>{url && <CopyButton value={url} label="Copy URL" />}</div>
          <p className="agent-server-help">Apps that sign in for you, such as Claude, ChatGPT or Cursor’s connectors, only need this URL: they open SaveYoRupee and ask you to approve. Agents that take a token, such as Claude Code, Codex or scripts, need one from below.</p>
        </div>
        <div className="agent-access-head">
          <strong>Agents and tokens</strong>
          <button type="button" className="v2-button is-small is-primary" onClick={() => { setEditing(null); setFormOpen(true); }} disabled={atCap || connections === null} title={atCap ? `You can have ${MAX_ACTIVE_TOKENS} active tokens.` : undefined}><Plus size={15} weight="bold" />New token</button>
        </div>
        {connections === null && !error ? <p className="connected-apps-empty" aria-busy="true">Loading…</p>
          : connections && connections.length === 0 ? <p className="connected-apps-empty">No agent can reach your ledger yet.</p>
          : connections && (
            <ul className="connected-apps-list agent-access-list">
              {connections.map((connection) => {
                const state = connectionState(connection.expiresAt);
                const expires = expiryText(connection);
                return (
                  <li key={connection.id} className={state === "expired" ? "is-expired" : undefined}>
                    <div className="connected-apps-copy">
                      <span className="agent-access-name">
                        <strong>{connection.name}</strong>
                        {connection.kind === "token"
                          ? <span className="agent-badge"><Key size={12} weight="bold" />Token{connection.tokenHint ? ` ···${connection.tokenHint}` : ""}</span>
                          : <span className={`agent-badge${connection.verified ? " is-verified" : ""}`}>{connection.verified && <ShieldCheck size={12} weight="bold" />}{connection.verified ? "App" : "App · self-registered"}</span>}
                        {state !== "active" && <span className={`agent-badge is-${state}`}>{state === "expired" ? "Expired" : "Expiring"}</span>}
                      </span>
                      <span>{accessSummary(connection.scopes)}</span>
                      <small>{connection.kind === "token" ? "Created" : "Connected"} {dateLabel(connection.connectedAt)} · {connection.lastUsedAt ? `last used ${dateLabel(connection.lastUsedAt)}` : "not used yet"}{expires ? ` · ${expires}` : ""}</small>
                    </div>
                    <div className="agent-access-actions">
                      {connection.kind === "token" && <button type="button" className="icon-button" aria-label={`Edit ${connection.name}`} title="Edit" onClick={() => { setEditing(connection); setFormOpen(true); }}><PencilSimple size={16} /></button>}
                      {connection.kind === "token" && state !== "expired" && <button type="button" className="icon-button" aria-label={`Replace the value of ${connection.name}`} title="Replace value" onClick={() => setConfirm({ action: "rotate", connection })}><ArrowsClockwise size={16} /></button>}
                      <button type="button" className="v2-button is-small is-danger" onClick={() => setConfirm({ action: "remove", connection })}>{connection.kind === "token" ? <><Trash size={15} />Delete</> : "Disconnect"}</button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        {atCap && <p className="agent-form-hint">You have {MAX_ACTIVE_TOKENS} active tokens. Delete one to make another.</p>}
        <FormError message={error} />
      </>}

      <AgentTokenForm opened={formOpen} editing={editing} onClose={() => setFormOpen(false)}
        onCreated={({ token, connection }) => { upsert(connection as unknown as Connection); setFormOpen(false); setRevealed({ token, name: connection.name, rotated: false }); }}
        onSaved={(connection) => { upsert(connection as unknown as Connection); setFormOpen(false); }} />
      <AgentTokenReveal token={revealed?.token ?? null} name={revealed?.name ?? ""} rotated={revealed?.rotated} url={url} onClose={() => setRevealed(null)} />

      <Modal opened={confirm !== null} onClose={closeConfirm} centered closeOnClickOutside={!working} closeOnEscape={!working} withCloseButton={!working} overlayProps={{ backgroundOpacity: .55, blur: 5 }}
        title={<span className="agent-modal-title">{confirm?.action === "rotate" ? "Replace this token’s value?" : confirm?.connection.kind === "token" ? "Delete this token?" : `Disconnect ${confirm?.connection.name ?? "this app"}?`}</span>}>
        {confirm && (
          <form className="agent-token-form" onSubmit={(event) => { event.preventDefault(); void runConfirm(); }} aria-busy={working}>
            <p className="agent-confirm-copy">{confirm.action === "rotate"
              ? `“${confirm.connection.name}” gets a new value with the same access and expiry. The old value stops working at once, so update the agent that uses it.`
              : confirm.connection.kind === "token"
                ? `Anything using “${confirm.connection.name}” loses access on its next request. This can’t be undone.`
                : `${confirm.connection.name} loses access on its next request. To use it again, connect it again from the app.`}</p>
            {rotateNeedsPassword && <PasswordInput label="Your password" description="This token can change entries." value={confirmPassword} onChange={(event) => setConfirmPassword(event.currentTarget.value)} autoComplete="current-password" disabled={working} data-autofocus />}
            <FormError message={confirmError} />
            <div className="agent-form-actions">
              <button type="button" className="v2-button" onClick={closeConfirm} disabled={working}>Cancel</button>
              <button type="submit" className={`v2-button ${confirm.action === "rotate" ? "is-primary" : "is-danger"}`} disabled={working}>{working ? <><ButtonSpinner />Working…</> : confirm.action === "rotate" ? "Replace value" : confirm.connection.kind === "token" ? "Delete token" : "Disconnect"}</button>
            </div>
          </form>
        )}
      </Modal>
    </article>
  );
}
