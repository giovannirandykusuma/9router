"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import PropTypes from "prop-types";
import { Button, ModelSelectModal, SegmentedControl } from "@/shared/components";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import { updateSelection, toggleEntry } from "./keyAccessDraft";
import styles from "./KeyEditor.module.css";

const SCOPES = [
  { value: "all", label: "All models" },
  { value: "selected", label: "Selected only" },
];

export function KeyAccessSummary({ access, onEdit }) {
  const count = access?.allow?.length || 0;
  const providers = access?.allowedProviders?.length || 0;
  const accounts = access?.allowedConnections?.length || 0;
  const denied = access?.restricted && count === 0 && providers === 0 && accounts === 0;
  const scope = [providers && `${providers} provider${providers > 1 ? "s" : ""}`, accounts && `${accounts} account${accounts > 1 ? "s" : ""}`, count && `${count} model${count > 1 ? "s" : ""}`].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      className={`text-xs hover:underline ${denied ? "font-medium text-danger" : "text-text-muted hover:text-text-main"}`}
      onClick={onEdit}
      title={count ? access.allow.join(", ") : "Edit access"}
    >
      {!access?.restricted ? "All models" : denied ? "No models allowed" : `Selected only · ${scope}`}
    </button>
  );
}

// Draft only. Nothing changes on the server until the key editor is saved.
export default function KeyAccessControls({ access, onChange, pickerOpen, setPickerOpen }) {
  const [activeProviders, setActiveProviders] = useState([]);
  const [modelAliases, setModelAliases] = useState({});

  const openPicker = async () => {
    setPickerOpen(true);
    // Same sources the combo editor feeds the picker with.
    try {
      const [providersRes, aliasRes] = await Promise.all([fetch("/api/providers"), fetch("/api/models/alias")]);
      if (providersRes.ok) setActiveProviders((await providersRes.json()).connections || []);
      if (aliasRes.ok) setModelAliases((await aliasRes.json()).aliases || {});
    } catch (error) {
      console.log("Error loading picker data:", error);
    }
  };

  const allowedProviders = access.allowedProviders || [];
  const allowedConnections = access.allowedConnections || [];
  const [connections, setConnections] = useState([]);
  const [nodes, setNodes] = useState([]);
  const [loadError, setLoadError] = useState(false);
  const { restricted } = access;

  // Provider + account allowlists are independent of the model list and are
  // intersected by the engine. Missing account ids stay visible so deleting an
  // account cannot silently widen a specific-account policy.
  useEffect(() => {
    if (!restricted) return;
    let cancelled = false;
    Promise.all([fetch("/api/providers"), fetch("/api/provider-nodes")])
      .then(async ([accounts, providers]) => {
        if (!accounts.ok || !providers.ok) throw new Error("Unable to load accounts");
        return Promise.all([accounts.json(), providers.json()]);
      })
      .then(([accounts, providers]) => {
        if (cancelled) return;
        setConnections(accounts.connections || []);
        setNodes(providers.nodes || []);
        setLoadError(false);
      })
      .catch(() => { if (!cancelled) setLoadError(true); });
    return () => { cancelled = true; };
  }, [restricted]);

  const providerIds = [...new Set([...connections.map((c) => c.provider), ...allowedProviders])].sort();
  const providerName = (id) => nodes.find((n) => n.id === id)?.name || AI_PROVIDERS[id]?.name || id;
  const missing = allowedConnections.filter((id) => !connections.some((c) => c.id === id));
  const empty = !access.allow.length && !allowedProviders.length && !allowedConnections.length;

  // Always spread the current access: provider/account lists must survive model edits.
  const select = (models, selected) => {
    onChange({ ...access, restricted: true, allow: updateSelection(access.allow, models, selected) });
  };

  return (
    <div className="flex flex-col gap-3 border-t border-border pt-4" data-testid="key-access">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-text-main">Model access</span>
        <SegmentedControl
          size="sm"
          ariaLabel="Model access"
          options={SCOPES}
          value={access.restricted ? "selected" : "all"}
          onChange={(scope) => onChange({ ...access, restricted: scope === "selected" })}
          className={styles.segments}
        />
      </div>
      {access.restricted && (
        <div className="flex flex-wrap items-center gap-1.5">
          {empty && (
            <p role="status" className="w-full text-xs text-warning">
              Nothing selected. This key will not be able to make requests.
            </p>
          )}
          {access.allow.map((entry) => (
            <span key={entry} className="flex max-w-full items-center gap-1 rounded-xl bg-brand-500/10 pl-2.5 font-mono text-xs text-text-main">
              <span className="break-all">{entry}</span>
              <button
                type="button"
                onClick={() => select([{ value: entry }], false)}
                className="grid size-7 shrink-0 place-items-center rounded-full text-text-muted hover:text-danger"
                aria-label={`Remove ${entry}`}
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </span>
          ))}
          <Button size="sm" variant="secondary" icon="add" onClick={openPicker}>
            Add combo or model
          </Button>
        </div>
      )}
      {restricted && (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-text-muted">
            Selected providers, accounts, and models are combined as restrictions. Leave a section empty for no additional restriction.
          </p>
          {loadError && <p className="text-xs text-danger">Could not load accounts. Saved restrictions remain unchanged.</p>}
          <fieldset className="flex flex-col gap-1">
            <legend className="text-xs font-medium text-text-muted">Providers {allowedProviders.length ? `(${allowedProviders.length})` : "(all)"}</legend>
            {providerIds.map((id) => (
              <label key={id} className="flex min-h-7 items-center gap-2 text-xs">
                <input type="checkbox" checked={allowedProviders.includes(id)} onChange={() => onChange({ ...access, allowedProviders: toggleEntry(allowedProviders, id) })} />
                {providerName(id)}
              </label>
            ))}
          </fieldset>
          <fieldset className="flex flex-col gap-1">
            <legend className="text-xs font-medium text-text-muted">Accounts {allowedConnections.length ? `(${allowedConnections.length} selected only)` : "(all within allowed providers)"}</legend>
            <p className="text-xs text-text-muted">Selecting any account excludes every other account. Unavailable or deleted accounts never fall back to an unselected account.</p>
            {connections.map((c) => (
              <label key={c.id} className="flex min-h-7 items-center gap-2 text-xs">
                <input type="checkbox" checked={allowedConnections.includes(c.id)} onChange={() => onChange({ ...access, allowedConnections: toggleEntry(allowedConnections, c.id) })} />
                {providerName(c.provider)} — {c.name || c.email || c.id}{c.isActive === false ? " (inactive)" : ""}
              </label>
            ))}
            {missing.map((id) => (
              <label key={id} className="flex min-h-7 items-center gap-2 text-xs text-warning">
                <input type="checkbox" checked onChange={() => onChange({ ...access, allowedConnections: allowedConnections.filter((v) => v !== id) })} />
                Unavailable account ({id}) — still restricted
              </label>
            ))}
          </fieldset>
        </div>
      )}
      {/* The picker must be outside the inert, scrollable parent dialog. */}
      {pickerOpen && createPortal(
        <ModelSelectModal
          isOpen
          onClose={() => setPickerOpen(false)}
          onSelect={(model) => select([model], true)}
          onDeselect={(model) => select([model], false)}
          onSelectBatch={(models) => select(models, true)}
          onDeselectBatch={(models) => select(models, false)}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title="Allowed combos and models"
          addedModelValues={access.allow}
          closeOnSelect={false}
        />,
        document.body
      )}
    </div>
  );
}

const accessShape = PropTypes.shape({
  restricted: PropTypes.bool.isRequired,
  allow: PropTypes.arrayOf(PropTypes.string).isRequired,
  allowedProviders: PropTypes.arrayOf(PropTypes.string),
  allowedConnections: PropTypes.arrayOf(PropTypes.string),
});
KeyAccessSummary.propTypes = { access: accessShape, onEdit: PropTypes.func.isRequired };
KeyAccessControls.propTypes = {
  access: accessShape.isRequired,
  onChange: PropTypes.func.isRequired,
  pickerOpen: PropTypes.bool.isRequired,
  setPickerOpen: PropTypes.func.isRequired,
};
