"use client";

import { Modal, SegmentedControl } from "@mantine/core";
import { Check, Copy, Key, WarningCircle } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { setupSnippets } from "../lib/agent-setup-snippets";

/** A copy button that confirms for a moment. Falls back to selecting the text when the clipboard is blocked. */
export function CopyButton({ value, label = "Copy", className = "v2-button is-small" }: { value: string; label?: string; className?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = window.setTimeout(() => setState("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [state]);
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); setState("copied"); } catch { setState("failed"); }
  };
  return (
    <button type="button" className={className} onClick={() => void copy()} aria-live="polite">
      {state === "copied" ? <><Check size={15} weight="bold" />Copied</> : state === "failed" ? "Select and copy" : <><Copy size={15} />{label}</>}
    </button>
  );
}

/**
 * Shows a new token's value once, with setup for common MCP clients. Closing it is the last chance
 * to copy: only a hash is kept.
 */
export function AgentTokenReveal({ token, name, url, rotated, onClose }: { token: string | null; name: string; url: string; rotated?: boolean; onClose: () => void }) {
  const snippets = token ? setupSnippets(url, token) : [];
  const [client, setClient] = useState("claude-code");
  const snippet = snippets.find((item) => item.id === client) ?? snippets[0];
  useEffect(() => { if (token) setClient("claude-code"); }, [token]);

  return (
    <Modal opened={Boolean(token)} onClose={onClose} centered size="xl" overlayProps={{ backgroundOpacity: .55, blur: 5 }} closeOnClickOutside={false}
      title={<span className="agent-modal-title"><Key size={20} weight="duotone" />{rotated ? `New value for “${name}”` : `“${name}” is ready`}</span>}>
      {token && snippet && (
        <div className="agent-reveal">
          <p className="agent-reveal-warning" role="note"><WarningCircle size={18} weight="duotone" aria-hidden="true" /><span>Copy it now. SaveYoRupee keeps only a fingerprint, so this token can’t be shown again.{rotated ? " The old value has stopped working." : ""}</span></p>
          <section className="agent-reveal-section" aria-labelledby="agent-token-label">
            <h3 id="agent-token-label" className="agent-reveal-heading">Your token</h3>
            <div className="agent-secret">
              <code aria-labelledby="agent-token-label">{token}</code>
              <CopyButton value={token} label="Copy token" className="v2-button is-small is-primary" />
            </div>
          </section>
          <section className="agent-reveal-section" aria-labelledby="agent-setup-label">
            <h3 id="agent-setup-label" className="agent-reveal-heading">Set up your agent</h3>
            <SegmentedControl value={snippet.id} onChange={setClient} data={snippets.map((item) => ({ value: item.id, label: item.label }))} fullWidth className="agent-setup-tabs" />
            <div className="agent-code">
              <div className="agent-code-bar">
                <span>{snippet.where}</span>
                <CopyButton value={snippet.code} className="v2-button is-small agent-code-copy" />
              </div>
              <pre><code>{snippet.code}</code></pre>
            </div>
          </section>
          <div className="agent-reveal-footer"><button type="button" className="v2-button is-primary" onClick={onClose}>I’ve copied it</button></div>
        </div>
      )}
    </Modal>
  );
}
