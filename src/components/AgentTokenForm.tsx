"use client";

import { Checkbox, Modal, PasswordInput, Radio, Select, TextInput } from "@mantine/core";
import { Key } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import {
  ACCESS_PRESETS, AGENT_SCOPE_IDS, AGENT_SCOPES, DEFAULT_EXPIRY_DAYS, DEFAULT_PRESET, expiryChoicesFor, expiryLabel, grantsWrite, normalizeScopes, presetFor,
  TOKEN_NAME_MAX, WRITE_MAX_DAYS, type AgentScope,
} from "../lib/agent-access";
import { readResponse, responseMessage, toUserMessage } from "../lib/user-messages";
import { ButtonSpinner } from "./ButtonSpinner";
import { FormError } from "./FormError";

export interface TokenConnection { id: string; name: string; scopes: string[]; expiresAt: string | null }

const KEEP = "keep";
const NEVER = "never";
const dateLabel = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" }).format(new Date(iso));

/**
 * Creates a personal access token or changes one. Access is a preset or a custom mix of scopes;
 * expiry choices narrow to 90 days once writing is on, and writing asks for the password.
 */
export function AgentTokenForm({ opened, editing, onClose, onCreated, onSaved }: {
  opened: boolean;
  editing: TokenConnection | null;
  onClose: () => void;
  onCreated: (result: { token: string; connection: TokenConnection & Record<string, unknown> }) => void;
  onSaved: (connection: TokenConnection & Record<string, unknown>) => void;
}) {
  const [name, setName] = useState("");
  const [preset, setPreset] = useState<string>(DEFAULT_PRESET);
  const [custom, setCustom] = useState<AgentScope[]>([]);
  const [expiry, setExpiry] = useState<string>(String(DEFAULT_EXPIRY_DAYS));
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!opened) return;
    setError(null); setPassword(""); setBusy(false);
    if (editing) {
      const match = presetFor(editing.scopes);
      setName(editing.name);
      setPreset(match?.id ?? "custom");
      setCustom(normalizeScopes(editing.scopes));
      setExpiry(KEEP);
    } else {
      setName(""); setPreset(DEFAULT_PRESET); setCustom(["ledger:read"]); setExpiry(String(DEFAULT_EXPIRY_DAYS));
    }
  }, [opened, editing]);

  const scopes = useMemo<AgentScope[]>(() => preset === "custom" ? normalizeScopes(custom) : [...(ACCESS_PRESETS.find((item) => item.id === preset)?.scopes ?? [])], [preset, custom]);
  const writes = grantsWrite(scopes);
  const choices = expiryChoicesFor(scopes);
  // The current expiry can stay only while it's in the future and, with writing, within 90 days.
  const currentExpiry = editing?.expiresAt ? new Date(editing.expiresAt).getTime() : null;
  const keepAllowed = Boolean(editing)
    && (currentExpiry === null || currentExpiry > Date.now())
    && (!writes || (currentExpiry !== null && currentExpiry <= Date.now() + WRITE_MAX_DAYS * 86_400_000 + 60_000));

  // Turning on writing can make the chosen expiry unavailable; fall back to the longest allowed.
  useEffect(() => {
    if (expiry === KEEP && keepAllowed) return;
    const value = expiry === NEVER ? null : expiry === KEEP ? undefined : Number(expiry);
    if (value === undefined || !choices.includes(value)) setExpiry(String(writes ? WRITE_MAX_DAYS : DEFAULT_EXPIRY_DAYS));
  }, [writes, expiry, keepAllowed, choices]);

  const scopesChanged = editing ? scopes.join(" ") !== normalizeScopes(editing.scopes).join(" ") : true;
  const needsPassword = writes && (!editing || scopesChanged || expiry !== KEEP);
  const writeWithoutRead = preset === "custom" && custom.includes("ledger:write") && !custom.includes("ledger:read");

  const toggleCustom = (scope: AgentScope, checked: boolean) => {
    setCustom((current) => {
      let next = checked ? [...current, scope] : current.filter((item) => item !== scope);
      // Full reading already covers summaries; keep the two choices from overlapping.
      if (checked && scope === "ledger:read") next = next.filter((item) => item !== "reports:read");
      if (checked && scope === "reports:read") next = next.filter((item) => item !== "ledger:read" && item !== "ledger:write");
      if (checked && scope === "ledger:write" && !next.includes("ledger:read")) next = [...next.filter((item) => item !== "reports:read"), "ledger:read"];
      if (!checked && scope === "ledger:read") next = next.filter((item) => item !== "ledger:write");
      return normalizeScopes(next);
    });
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!name.trim()) { setError("Give the token a name, such as the agent or computer that will use it."); return; }
    if (!scopes.length) { setError("Choose what this token can do."); return; }
    if (needsPassword && !password) { setError("Enter your password to give an agent writing access."); return; }
    setBusy(true); setError(null);
    const expiresInDays = expiry === NEVER ? null : Number(expiry);
    const body = editing
      ? { name, ...(scopesChanged ? { scopes } : {}), ...(expiry === KEEP ? {} : { expiresInDays }), ...(needsPassword ? { password } : {}) }
      : { name, scopes, expiresInDays, ...(needsPassword ? { password } : {}) };
    try {
      const response = await fetch(editing ? `/api/agent-access/tokens/${encodeURIComponent(editing.id)}` : "/api/agent-access/tokens", {
        method: editing ? "PATCH" : "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const parsed = await readResponse<{ token?: string; connection?: TokenConnection & Record<string, unknown> }>(response);
      if (!parsed.ok || !parsed.body?.connection) throw new Error(responseMessage(parsed, editing ? "Could not save the token." : "Could not create the token."));
      if (editing) onSaved(parsed.body.connection);
      else if (parsed.body.token) onCreated({ token: parsed.body.token, connection: parsed.body.connection });
    } catch (caught) {
      setError(toUserMessage(caught, null, editing ? "Could not save the token." : "Could not create the token."));
      setBusy(false);
    }
  };

  const expiryData = [
    ...(editing ? [{ value: KEEP, label: editing.expiresAt ? `Keep current (${dateLabel(editing.expiresAt)})` : "Keep current (never)", disabled: !keepAllowed }] : []),
    ...choices.map((days) => ({ value: days === null ? NEVER : String(days), label: expiryLabel(days) })),
  ];

  return (
    <Modal opened={opened} onClose={() => { if (!busy) onClose(); }} centered size="lg" closeOnClickOutside={!busy} closeOnEscape={!busy} withCloseButton={!busy}
      overlayProps={{ backgroundOpacity: .55, blur: 5 }} title={<span className="agent-modal-title"><Key size={20} weight="duotone" />{editing ? "Edit token" : "New agent token"}</span>}>
      <form className="agent-token-form" onSubmit={submit} aria-busy={busy}>
        <TextInput label="Name" description="Where it will be used, so you can tell tokens apart." placeholder="e.g. Claude Code on my laptop" value={name} maxLength={TOKEN_NAME_MAX} onChange={(event) => setName(event.currentTarget.value)} disabled={busy} data-autofocus required />
        <Radio.Group label="Access" value={preset} onChange={setPreset} name="token-access">
          <div className="agent-presets">
            {ACCESS_PRESETS.map((item) => <Radio key={item.id} value={item.id} label={item.label} description={item.hint} disabled={busy} />)}
            <Radio value="custom" label="Custom" description="Pick exactly what it can do." disabled={busy} />
          </div>
        </Radio.Group>
        {preset === "custom" && (
          <div className="agent-custom-scopes" role="group" aria-label="Custom access">
            {AGENT_SCOPE_IDS.map((scope) => <Checkbox key={scope} checked={custom.includes(scope)} onChange={(event) => toggleCustom(scope, event.currentTarget.checked)} label={<code>{scope}</code>} description={AGENT_SCOPES[scope]} disabled={busy} />)}
            {writeWithoutRead && <p className="agent-form-hint">Changing entries also needs reading the whole ledger.</p>}
          </div>
        )}
        <Select label="Expires" value={expiry} onChange={(value) => value && setExpiry(value)} data={expiryData} allowDeselect={false} disabled={busy}
          description={writes ? `Writing access lasts at most ${WRITE_MAX_DAYS} days.` : "You can delete the token any time."} />
        {needsPassword && <PasswordInput label="Your password" description="Needed to give an agent writing access." value={password} onChange={(event) => setPassword(event.currentTarget.value)} autoComplete="current-password" disabled={busy} required />}
        <FormError message={error} />
        <div className="agent-form-actions">
          <button type="button" className="v2-button" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="v2-button is-primary" disabled={busy || !scopes.length || writeWithoutRead}>{busy ? <><ButtonSpinner />{editing ? "Saving…" : "Creating…"}</> : editing ? "Save" : "Create token"}</button>
        </div>
      </form>
    </Modal>
  );
}
