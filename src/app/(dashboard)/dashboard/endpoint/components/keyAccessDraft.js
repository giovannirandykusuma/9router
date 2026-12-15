import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";
import { normalizeAllowList } from "@/shared/utils/keyAccess.js";

const same = (a = [], b = []) => a.length === b.length && a.every((entry, i) => entry === b[i]);

// The catalog can add or remove several targets in a single action.
export function updateSelection(allow, models, selected) {
  const values = models.map((model) => model.value);
  if (selected) return normalizeAllowList([...allow, ...values]);
  const removed = new Set(values.map((value) => value.toLowerCase()));
  return allow.filter((entry) => !removed.has(entry.toLowerCase()));
}

// Add or remove one provider / account id in an independent allowlist.
export function toggleEntry(list = [], value) {
  return list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];
}

// Keep the selection in the draft while switching modes. Save an empty
// restricted list as deny-all; do not rewrite access on metadata-only edits.
// Provider and account allowlists (fail-closed isolation) travel with the
// model allowlist: a save must never drop them.
export function accessPatch(original, draft) {
  original ||= KEY_ACCESS_UNRESTRICTED;
  const access = draft.restricted ? draft : KEY_ACCESS_UNRESTRICTED;
  const unchanged = original.restricted === access.restricted
    && same(original.allow, access.allow)
    && same(original.allowedProviders, access.allowedProviders)
    && same(original.allowedConnections, access.allowedConnections);
  // The draft is spread from the saved access, so it carries the provider and
  // account lists untouched; the whole object is sent, never just `allow`.
  return unchanged ? {} : { access };
}

export function keyEditPatch(key, { name, note, access, limit, rpmLimit, expiresAt }) {
  // A model-only edit must not reset a budget changed in another tab.
  const patch = accessPatch(key.access, access);
  if (name !== (key.name || "")) patch.name = name.trim();
  if (note !== (key.note || "")) patch.note = note.trim();
  if (limit?.type !== key.limit?.type || limit?.value !== key.limit?.value || limit?.reset !== key.limit?.reset) {
    patch.limit = limit;
  }
  if (rpmLimit !== undefined && (rpmLimit || null) !== (key.rpmLimit || null)) patch.rpmLimit = rpmLimit;
  if (expiresAt !== (key.expiresAt || null)) patch.expiresAt = expiresAt;
  return patch;
}
