// Process-local request lifetimes. No age-based expiry: reasoning streams can
// legitimately run for minutes. Each owner must release its own request once.
export function createActiveRequestTracker(pending, onChange, onError, onActivity = () => {}) {
  const requests = new Map();
  const groupCounts = new Map(); // provider/account/model -> live count (upstream topology sync)
  const groupKey = (r) => JSON.stringify([r.connectionId, r.model, r.provider]);
  const bumpGroup = (r, delta) => {
    const key = groupKey(r);
    const next = (groupCounts.get(key) || 0) + delta;
    if (next > 0) groupCounts.set(key, next); else groupCounts.delete(key);
    if ((delta > 0 && next === 1) || (delta < 0 && next === 0)) onActivity();
  };
  function adjust(model, provider, connectionId, delta) {
    const key = provider ? `${model} (${provider})` : model;
    const bump = (counts) => {
      const count = (counts[key] || 0) + delta;
      if (count > 0) counts[key] = count;
      else delete counts[key];
    };
    bump(pending.byModel);
    if (connectionId) {
      if (!pending.byAccount[connectionId]) pending.byAccount[connectionId] = {};
      bump(pending.byAccount[connectionId]);
      if (!Object.keys(pending.byAccount[connectionId]).length) delete pending.byAccount[connectionId];
    }
  }
  return function track(model, provider, connectionId, started, error = false) {
    if (!started) {
      // Compatibility for callers using the original start/stop interface.
      const entry = [...requests.values()].find((r) => r.model === model && r.provider === provider && r.connectionId === connectionId);
      entry?.finish(error);
      return;
    }
    const id = Symbol();
    const finish = (failed = false) => {
      const entry = requests.get(id);
      if (!requests.delete(id)) return;
      bumpGroup(entry, -1);
      adjust(model, provider, connectionId, -1);
      if (failed && provider) onError(provider);
      onChange();
    };
    const record = { model, provider, connectionId, finish };
    requests.set(id, record);
    bumpGroup(record, 1);
    adjust(model, provider, connectionId, 1);
    onChange();
    return finish;
  };
  track.getActiveProviders = () => [...new Set([...requests.values()].map((r) => r.provider).filter(Boolean))];
  return track;
}
