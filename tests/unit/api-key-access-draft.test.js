import { describe, expect, it } from "vitest";
import { accessPatch, keyEditPatch, updateSelection, toggleEntry } from "@/app/(dashboard)/dashboard/endpoint/components/keyAccessDraft.js";

const all = { restricted: false, allow: [] };
const selected = { restricted: true, allow: ["Team", "openai/gpt-4o"] };
const none = { restricted: true, allow: [] };

describe("API key editor access draft", () => {
  it("never re-sends unchanged access alongside metadata", () => {
    for (const original of [all, selected, none]) {
      expect(accessPatch(original, { ...original, allow: [...original.allow] })).toEqual({});
    }
  });

  it("distinguishes explicitly allowing all targets from selecting none", () => {
    expect(accessPatch(all, none)).toEqual({ access: none });
    expect(accessPatch(selected, none)).toEqual({ access: none });
    expect(accessPatch(none, all)).toEqual({ access: all });
  });

  it("clears inactive targets only in the payload, not when toggling the draft", () => {
    const draft = { ...selected, restricted: false };
    expect(accessPatch(selected, draft)).toEqual({ access: all });
    expect(accessPatch(all, draft)).toEqual({});
    expect(draft.allow).toEqual(["Team", "openai/gpt-4o"]);
  });

  it("handles a whole picker batch and retains the first spelling of each target", () => {
    const models = [{ value: "team" }, { value: "openai/gpt-4o" }, { value: "Review" }];
    const allow = updateSelection(["Team"], models, true);
    expect(allow).toEqual(["Team", "openai/gpt-4o", "Review"]);
    expect(updateSelection(allow, models, false)).toEqual([]);
    expect(allow).toHaveLength(3);
  });
});

describe("API key editor payload", () => {
  const existing = {
    name: "Long".repeat(30), note: " note ", access: selected,
    limit: { type: "tokens", value: 50000, reset: "monthly" },
    expiresAt: "2032-12-01T04:30:00.000Z",
  };

  it("does not send stale limits or legacy metadata on an access-only edit", () => {
    expect(keyEditPatch(existing, { ...existing, access: none })).toEqual({ access: none });
    expect(keyEditPatch(existing, { ...existing, limit: { ...existing.limit } })).toEqual({});
  });

  it("only sends changed fields, including deliberate removals", () => {
    expect(keyEditPatch(existing, { ...existing, name: "  Team " })).toEqual({ name: "Team" });
    const changes = { limit: null, expiresAt: null, note: "", access: all };
    expect(keyEditPatch(existing, { ...existing, ...changes })).toEqual(changes);
  });
});

describe("fork fields survive the single-Save editor", () => {
  const scoped = {
    restricted: true,
    allow: ["team"],
    allowedProviders: ["openai", "claude"],
    allowedConnections: ["conn-1"],
  };
  const key = {
    name: "Fehru", note: "", access: scoped, rpmLimit: 60,
    limit: { type: "tokens", value: 5000000, reset: "monthly" },
    expiresAt: "2032-12-01T04:30:00.000Z",
  };
  // What the editor submits when nothing was touched (KeyLimitFields is JSX, so
  // its payload shape is mirrored here: rpmLimit, limit, expiresAt).
  const draftOf = (k) => ({
    name: k.name, note: k.note, access: k.access,
    rpmLimit: Number(String(k.rpmLimit || "")) || null,
    limit: k.limit ? { ...k.limit } : null,
    expiresAt: k.expiresAt || null,
  });

  it("opening and saving without edits sends nothing (no silent reset)", () => {
    expect(keyEditPatch(key, draftOf(key))).toEqual({});
  });

  it("round-trips rpmLimit and the limit form", () => {
    expect(draftOf(key)).toMatchObject({ rpmLimit: 60, limit: key.limit });
    expect(keyEditPatch(key, { ...draftOf(key), rpmLimit: 120 })).toEqual({ rpmLimit: 120 });
    expect(keyEditPatch(key, { ...draftOf(key), rpmLimit: null })).toEqual({ rpmLimit: null });
  });

  it("a model-list edit still carries provider and account allowlists", () => {
    const next = { ...scoped, allow: updateSelection(scoped.allow, [{ value: "extra" }], true) };
    expect(keyEditPatch(key, { ...draftOf(key), access: next })).toEqual({
      access: { restricted: true, allow: ["team", "extra"], allowedProviders: ["openai", "claude"], allowedConnections: ["conn-1"] },
    });
  });

  it("provider/account edits are detected and sent in full", () => {
    const next = { ...scoped, allowedProviders: toggleEntry(scoped.allowedProviders, "claude"), allowedConnections: [] };
    expect(keyEditPatch(key, { ...draftOf(key), access: next }).access).toEqual({
      restricted: true, allow: ["team"], allowedProviders: ["openai"], allowedConnections: [],
    });
  });

  it("an allowlist-only key (no models) is not treated as deny-all or unchanged", () => {
    const providerOnly = { restricted: true, allow: [], allowedProviders: ["openai"], allowedConnections: [] };
    const k = { ...key, access: providerOnly };
    expect(keyEditPatch(k, draftOf(k))).toEqual({});
    expect(keyEditPatch(k, { ...draftOf(k), access: { ...providerOnly, allowedProviders: [] } }).access.allowedProviders).toEqual([]);
  });
});
