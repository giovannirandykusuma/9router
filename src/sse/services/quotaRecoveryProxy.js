import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";

// Background quota reads have no reason to risk sending account credentials
// directly. Keep the lock if a configured proxy cannot be resolved.
export async function resolveQuotaRecoveryProxy(connection) {
  const config = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
  const relay = config.vercelRelayUrl || "";
  const proxyEnabled = config.connectionProxyEnabled === true;
  const proxyUrl = config.connectionProxyUrl || "";
  if (config.source === "error" ||
      ((config.strictProxy || config.proxyPoolId) && !relay && !(proxyEnabled && proxyUrl))) {
    return null;
  }
  return {
    proxyPoolId: config.proxyPoolId || null,
    connectionProxyEnabled: proxyEnabled,
    connectionProxyUrl: proxyUrl,
    connectionNoProxy: config.connectionNoProxy || "",
    vercelRelayUrl: relay,
    strictProxy: config.strictProxy === true,
  };
}
