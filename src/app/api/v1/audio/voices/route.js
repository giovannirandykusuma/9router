import { AI_PROVIDERS } from "@/shared/constants/providers";
import { listTtsVoices } from "@/lib/ttsVoices.js";

import { listConnectionVoices } from "@/lib/connectionVoices.js";
import { getProviderConnections } from "@/lib/localDb";
import { getKeyAccessContext, getAllowedConnectionIdsForProvider, getDiscoveryProviders, keyAccessDeniedResponse } from "@/sse/services/keyAccess.js";

const LOCAL = new Set(["edge-tts", "local-device"]);
const SUPPORTED = new Set(["elevenlabs", "deepgram", "inworld", ...LOCAL]);

export async function OPTIONS() {
  return new Response(null, {
    headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" },
  });
}

// GET /v1/audio/voices?provider={p}[&lang=xx]
// Returns OpenAI-style list with each voice's full model id ready for /v1/audio/speech
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const provider = searchParams.get("provider");
    const lang = searchParams.get("lang");

    if (!SUPPORTED.has(provider)) {
      return Response.json(
        { error: { message: `provider must be one of: ${[...SUPPORTED].join(", ")}`, type: "invalid_request_error" } },
        { status: 400, headers: { "Access-Control-Allow-Origin": "*" } },
      );
    }

    const access = await getKeyAccessContext(request);
    if (access?.denied) return access.denied;
    const discoveryProviders = await getDiscoveryProviders(access);
    const allowed = await getAllowedConnectionIdsForProvider(access, provider);
    if ((discoveryProviders && !discoveryProviders.has(provider)) || allowed?.size === 0) {
      return keyAccessDeniedResponse(access, provider);
    }
    let data;
    if (LOCAL.has(provider)) {
      if (allowed) return keyAccessDeniedResponse(access, provider);
      data = await listTtsVoices(provider, lang);
    } else {
      const connections = await getProviderConnections({ provider, isActive: true });
      const connection = connections.find((c) => c.apiKey && (!allowed || allowed.has(c.id)));
      if (!connection && allowed) return keyAccessDeniedResponse(access, provider);
      if (!connection) return Response.json({ error: { message: "No active voice catalog connection" } }, { status: 400 });
      data = await listConnectionVoices(provider, lang, connection);
    }

    // Internal API shape: { voices } when lang filter, else { byLang, languages }
    const rawVoices = lang
      ? (data.voices || [])
      : Object.values(data.byLang || {}).flatMap((l) => l.voices || []);

    // Use provider alias for /v1/audio/speech model param (matches skill convention e.g. el/, dg/, edge-tts/)
    const alias = AI_PROVIDERS[provider]?.alias || provider;
    const data_out = rawVoices.map((v) => ({
      id: v.id,
      name: v.name,
      lang: v.lang || "",
      gender: v.gender || "",
      model: `${alias}/${v.id}`,
    }));

    return Response.json({ object: "list", data: data_out }, {
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  } catch (err) {
    return Response.json(
      { error: { message: err.message || "Failed", type: "server_error" } },
      { status: 502, headers: { "Access-Control-Allow-Origin": "*" } },
    );
  }
}
