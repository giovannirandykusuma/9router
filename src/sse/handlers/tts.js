import { unmeteredLimitResponse, recordPaidUsage } from "../services/paidUsage.js";
import {
  extractApiKey, isValidApiKey,
  getProviderCredentials, markAccountUnavailable, clearAccountError,
} from "../services/auth.js";
import { getSettings } from "@/lib/localDb";
import { enforceApiKeyLimits } from "@/lib/apiKeyLimits.js";
import { getModelInfo, getComboModels } from "../services/model.js";
import {
  getKeyAccessContext,
  enforceKeyAccess,
  pruneComboModelsForKey,
  getAllowedConnectionIdsForProvider,
  keyAccessDeniedResponse,
} from "../services/keyAccess.js";
import { handleTtsCore } from "open-sse/handlers/ttsCore.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import { handleComboChat } from "open-sse/services/combo.js";
import * as log from "../utils/logger.js";

// Derived from providers.js: any TTS provider not noAuth requires stored credentials
const CREDENTIALED_PROVIDERS = new Set(
  Object.entries(AI_PROVIDERS)
    .filter(([, p]) => p.serviceKinds?.includes("tts") && !p.noAuth && p.ttsConfig?.authType !== "none")
    .map(([id]) => id)
);

export async function handleTts(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  const url = new URL(request.url);
  const modelStr = body.model;
  const responseFormat = url.searchParams.get("response_format") || body.response_format || "mp3"; // mp3 (default) | json
  const language = body.language || ""; // Optional language hint (currently used by Gemini)
  const style = body.style || ""; // Optional style/voice instructions (e.g. Xiaomi MiMo)
  log.request("POST", `${url.pathname} | ${modelStr} | format=${responseFormat}${language ? ` | lang=${language}` : ""}`);

  const apiKey = extractApiKey(request);
  const settings = await getSettings();
  if (settings.requireApiKey || apiKey) {
    if (!apiKey) return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    const valid = await isValidApiKey(apiKey);
    if (!valid) return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
  }

  const limitResponse = await enforceApiKeyLimits(apiKey);
  if (limitResponse) return limitResponse;

  if (!modelStr) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  if (!body.input) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing required field: input");

  // Per-key access control: requested target, before combo expansion.
  const keyAccess = await getKeyAccessContext(request, { metering: true });
  const keyAccessDenied = await enforceKeyAccess(keyAccess, modelStr);
  if (keyAccessDenied) return keyAccessDenied;

  // Combo expansion: model may be a combo name → run fallback/round-robin across models
  const comboModels = await getComboModels(modelStr);
  if (comboModels) {
    let activeModels = comboModels;
    if (keyAccess?.restricted) {
      const pruned = await pruneComboModelsForKey(keyAccess, comboModels, modelStr);
      if (!pruned || pruned.length === 0) {
        return keyAccessDeniedResponse(keyAccess, modelStr);
      }
      activeModels = pruned;
    }
    const comboStrategies = settings.comboStrategies || {};
    const comboStrategy = comboStrategies[modelStr]?.fallbackStrategy || settings.comboStrategy || "fallback";
    const comboStickyLimit = settings.comboStickyRoundRobinLimit;
    log.info("TTS", `Combo "${modelStr}" with ${activeModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
    return handleComboChat({
      body,
      models: activeModels,
      handleSingleModel: (b, m) => handleSingleModelTts(b, m, responseFormat, language, style, request, settings, keyAccess),
      log,
      comboName: modelStr,
      comboStrategy,
      comboStickyLimit,
    });
  }

  return handleSingleModelTts(body, modelStr, responseFormat, language, style, request, settings, keyAccess);
}

async function handleSingleModelTts(body, modelStr, responseFormat, language, style, request, settings, keyAccess = null) {
  const modelInfo = await getModelInfo(modelStr);
  if (!modelInfo.provider) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");

  const { provider, model } = modelInfo;
  log.info("ROUTING", `Provider: ${provider}, Voice: ${model}`);

  const allowedConnectionIds = await getAllowedConnectionIdsForProvider(keyAccess, provider);
  if (allowedConnectionIds && allowedConnectionIds.size === 0) {
    log.warn("AUTH", `key-access: provider "${provider}" is not allowed for this key`);
    return errorResponse(HTTP_STATUS.FORBIDDEN, `This API key is not allowed to use provider "${provider}"`);
  }

  const meteringDenied = unmeteredLimitResponse(keyAccess, "speech synthesis");
  if (meteringDenied) return meteringDenied;
  const record = (result, connectionId) => recordPaidUsage(keyAccess, {
    provider, model, connectionId, endpoint: "/v1/audio/speech",
    tokens: result.usage, meta: result.billableUnits,
  });

  // noAuth providers — no credential needed
  if (!CREDENTIALED_PROVIDERS.has(provider)) {
    if (allowedConnectionIds) return keyAccessDeniedResponse(keyAccess, modelStr);
    const result = await handleTtsCore({ provider, model, input: body.input, responseFormat, language, style });
    if (result.success) {
      record(result);
      return result.response;
    }
    return errorResponse(result.status || HTTP_STATUS.BAD_GATEWAY, result.error || "TTS failed");
  }

  // Credentialed providers — fallback loop (same pattern as embeddings)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;

  while (true) {
    const credentials = provider === "xai"
      ? await getProviderCredentials(provider, excludeConnectionIds, model, { allowedConnectionIds, authType: "apikey" })
      : await getProviderCredentials(provider, excludeConnectionIds, model, { allowedConnectionIds });

    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const msg = lastError || credentials.lastError || "Unavailable";
        const status = lastStatus || Number(credentials.lastErrorCode) || HTTP_STATUS.SERVICE_UNAVAILABLE;
        return unavailableResponse(status, `[${provider}/${model}] ${msg}`, credentials.retryAfter, credentials.retryAfterHuman);
      }
      if (excludeConnectionIds.size === 0) {
        if (provider === "ollama-local" && !allowedConnectionIds) {
          const result = await handleTtsCore({ provider, model, input: body.input, credentials: null, responseFormat, language, style });
          if (result.success) {
            record(result);
            return result.response;
          }
          return errorResponse(result.status || HTTP_STATUS.BAD_GATEWAY, result.error || "TTS failed");
        }
        return errorResponse(HTTP_STATUS.BAD_REQUEST, `No credentials for provider: ${provider}`);
      }
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable");
    }

    log.info("AUTH", `\x1b[32mUsing ${provider} account: ${credentials.connectionName}\x1b[0m`);

    const result = await handleTtsCore({
      provider, model, input: body.input, credentials, responseFormat, language, style, options: body,
      signal: request.signal, outboundProxyEnabled: settings.outboundProxyEnabled,
    });

    if (result.success) {
      record(result, credentials.connectionId);
      await clearAccountError(credentials.connectionId, credentials, model);
      return result.response;
    }

    const { shouldFallback } = await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model);
    if (shouldFallback) {
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      continue;
    }
    return result.response || errorResponse(result.status, result.error);
  }
}
