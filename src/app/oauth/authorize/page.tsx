"use client";

import { Checkbox, PasswordInput, Radio } from "@mantine/core";
import { CheckCircle, PlugsConnected, ShieldWarning, WarningCircle } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { ButtonSpinner } from "../../../components/ButtonSpinner";
import { useAuth } from "../../../context/AuthContext";
import { readResponse, toUserMessage, type ParsedResponse } from "../../../lib/user-messages";
import { AuthPage } from "../../../views/AuthPage";

interface ConsentDetails {
  client: { name: string; verified: boolean; returnsTo: string };
  scopes: { id: string; label: string }[];
  selected: string[];
  writeDays: number;
  account: string;
}

type Reading = "ledger:read" | "reports:read" | "none";

type View =
  | { state: "loading" }
  | { state: "ready"; details: ConsentDetails }
  | { state: "error"; message: string }
  | { state: "leaving"; approved: boolean };

/**
 * Consent for an app (such as Muse, Claude or Cursor) asking to connect. Every authorization stops
 * here for an explicit answer, even when the user approved the same app before. The user can grant
 * less than the app asked for; letting it change entries needs the account password.
 */
export default function AuthorizePage() {
  const { user, isDemo, loading } = useAuth();
  const [view, setView] = useState<View>({ state: "loading" });
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [reading, setReading] = useState<Reading>("none");
  const [draft, setDraft] = useState(false);
  const [write, setWrite] = useState(false);
  const [password, setPassword] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const query = typeof window === "undefined" ? "" : window.location.search;

  useEffect(() => {
    if (!user || isDemo) return;
    let active = true;
    fetch(`/api/oauth/authorize${query}`, { credentials: "same-origin", cache: "no-store" })
      .then(async (response) => {
        const body = await response.json().catch(() => ({})) as Partial<ConsentDetails> & { error?: string; redirect?: string | null };
        if (!active) return;
        if (response.ok && body.client && body.scopes) {
          const selected = body.selected ?? [];
          setReading(selected.includes("ledger:read") ? "ledger:read" : selected.includes("reports:read") ? "reports:read" : "none");
          setDraft(selected.includes("ledger:draft"));
          setWrite(selected.includes("ledger:write"));
          setView({ state: "ready", details: body as ConsentDetails });
        }
        else if (body.redirect) window.location.replace(body.redirect);
        else setView({ state: "error", message: body.error ?? "This connection request could not be read." });
      })
      .catch(() => { if (active) setView({ state: "error", message: "Can’t reach SaveYoRupee right now. Check your connection and open the link again." }); });
    return () => { active = false; };
  }, [user, isDemo, query]);

  const chosen = useMemo(() => [...(reading === "none" ? [] : [reading]), ...(draft ? ["ledger:draft"] : []), ...(write ? ["ledger:write"] : [])], [reading, draft, write]);

  const chooseReading = (value: string) => {
    setReading(value as Reading);
    // Changing entries needs the whole ledger, so narrowing reading also drops writing.
    if (value !== "ledger:read") setWrite(false);
  };
  const chooseWrite = (checked: boolean) => {
    setWrite(checked);
    if (checked) setReading("ledger:read");
    else setPassword("");
  };

  const decide = async (decision: "approve" | "deny") => {
    if (busy) return;
    if (decision === "approve" && chosen.length === 0) { setFormError("Choose at least one thing this app may do, or don’t allow it."); return; }
    if (decision === "approve" && write && !password) { setFormError("Enter your password to let this app change entries."); return; }
    setBusy(decision);
    setFormError(null);
    let parsed: ParsedResponse<{ redirect?: string | null; error?: string; needsPassword?: boolean }> | null = null;
    try {
      const response = await fetch("/api/oauth/authorize", {
        method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, decision, ...(decision === "approve" ? { scopes: chosen, ...(write ? { password } : {}) } : {}) }),
      });
      parsed = await readResponse<{ redirect?: string | null; error?: string; needsPassword?: boolean }>(response);
      if (!parsed.ok && (parsed.body?.needsPassword || response.status === 400) && !parsed.body?.redirect) {
        setFormError(parsed.body?.error ?? "Check your choices and try again.");
        setBusy(null);
        return;
      }
      const redirect = parsed.body?.redirect ?? null;
      if (!redirect) throw new Error("This connection request could not be completed.");
      setView({ state: "leaving", approved: parsed.ok && decision === "approve" });
      window.location.replace(redirect);
    } catch (error) {
      setView({ state: "error", message: toUserMessage(error, parsed && !parsed.ok ? parsed : null, "This connection request could not be completed.") });
      setBusy(null);
    }
  };

  if (loading) return <div className="boot-screen" aria-busy="true" />;
  if (!user && !isDemo) return <AuthPage />;
  if (isDemo) return <Screen icon={<WarningCircle size={26} weight="duotone" />} title="Sign in to connect apps">The demo ledger can’t be connected to other apps.</Screen>;
  if (view.state === "loading") return <div className="boot-screen" aria-busy="true" />;
  if (view.state === "error") return <Screen icon={<WarningCircle size={26} weight="duotone" />} title="Can’t connect this app">{view.message}</Screen>;
  if (view.state === "leaving") return <Screen icon={<CheckCircle size={26} weight="duotone" />} title={view.approved ? "Connected" : "Not connected"}>Taking you back…</Screen>;

  const { details } = view;
  const offered = new Set(details.scopes.map((scope) => scope.id));
  const label = (id: string) => details.scopes.find((scope) => scope.id === id)?.label ?? id;
  const name = details.client.name;
  const note = write
    ? `It can add, change and delete entries without asking you. Every change shows in Logs under its name, and this access ends after ${details.writeDays} days.`
    : draft
      ? "It can’t change or delete entries. Anything it sends waits for your review."
      : "It can only read. It can’t send or change anything.";
  return (
    <div className="boot-screen retry-screen consent-screen">
      <div className="retry-card consent-card" role="dialog" aria-labelledby="consent-title">
        <span className="retry-icon" aria-hidden="true"><PlugsConnected size={26} weight="duotone" /></span>
        <strong id="consent-title">Connect {name} to your ledger?</strong>
        {!details.client.verified && (
          <p className="consent-unverified" role="note">
            <ShieldWarning size={18} weight="duotone" aria-hidden="true" />
            <span><b>{name}</b> named itself when it registered, and SaveYoRupee hasn’t checked who made it. Allow it only if you started connecting from that app just now. You’ll go back to <b>{details.client.returnsTo}</b>.</span>
          </p>
        )}
        <p>Choose what {name} can do:</p>
        <div className="consent-choices">
          {(offered.has("ledger:read") || offered.has("reports:read")) && (
            <Radio.Group value={reading} onChange={chooseReading} label="Reading" name="consent-reading">
              <div className="consent-radios">
                {offered.has("ledger:read") && <Radio value="ledger:read" label="Whole ledger" description={label("ledger:read")} />}
                {offered.has("reports:read") && <Radio value="reports:read" label="Summaries only" description={label("reports:read")} />}
                <Radio value="none" label="Nothing" description="It can’t read your ledger." />
              </div>
            </Radio.Group>
          )}
          {offered.has("ledger:draft") && <Checkbox checked={draft} onChange={(event) => setDraft(event.currentTarget.checked)} label="Send messages for review" description={label("ledger:draft")} />}
          {offered.has("ledger:write") && <Checkbox checked={write} onChange={(event) => chooseWrite(event.currentTarget.checked)} label="Change entries" description={`${label("ledger:write")}. Needs your password and ends after ${details.writeDays} days.`} />}
          {write && <PasswordInput label="Your password" value={password} onChange={(event) => setPassword(event.currentTarget.value)} autoComplete="current-password" disabled={busy !== null} />}
        </div>
        <p className="consent-note">{note} You can remove it any time in Settings → Security.</p>
        {formError && <p className="consent-error" role="alert">{formError}</p>}
        <p className="consent-account">Signed in as {details.account}</p>
        <div className="consent-actions">
          <button type="button" className="secondary-button" onClick={() => void decide("deny")} disabled={busy !== null}>{busy === "deny" ? <><ButtonSpinner />Declining…</> : "Don’t allow"}</button>
          <button type="button" className="primary-button" onClick={() => void decide("approve")} disabled={busy !== null || chosen.length === 0}>{busy === "approve" ? <><ButtonSpinner />Connecting…</> : "Allow"}</button>
        </div>
      </div>
    </div>
  );
}

function Screen({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return <div className="boot-screen retry-screen" role="status"><div className="retry-card"><span className="retry-icon" aria-hidden="true">{icon}</span><strong>{title}</strong><p>{children}</p></div></div>;
}
