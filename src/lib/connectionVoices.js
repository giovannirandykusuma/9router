import { fetchElevenLabsVoices } from "open-sse/handlers/ttsCore.js";

const langNames = new Intl.DisplayNames(["en"], { type: "language" });

async function elevenlabs(apiKey, langFilter) {
  const voices = await fetchElevenLabsVoices(apiKey);

  // Group by all supported languages (verified_languages + labels.language)
  const byLang = Object.create(null);
  const addToLang = (code, voice) => {
    if (!byLang[code]) {
      byLang[code] = {
        code,
        name: (() => { try { return langNames.of(code); } catch { return code; } })(),
        voices: [],
      };
    }
    // Avoid duplicate voice in same lang
    if (!byLang[code].voices.find((v) => v.id === voice.voice_id)) {
      byLang[code].voices.push({
        id: voice.voice_id,
        name: voice.name,
        gender: voice.labels?.gender || "",
        lang: code,
        // premade voices are free; professional library voices added to account may require paid plan
        free_users_allowed: voice.category === "premade" || voice.is_owner === true
      });
    }
  };
  for (const v of voices) {
    // Add to primary language
    const primaryLang = v.labels?.language || "en";
    addToLang(primaryLang, v);
    // Add to all verified languages
    for (const vl of v.verified_languages || []) {
      if (vl.language && vl.language !== primaryLang) {
        addToLang(vl.language, v);
      }
    }
  }

  const languages = Object.values(byLang).sort((a, b) => a.name.localeCompare(b.name));

  // If lang filter requested, return only that group's voices
  if (langFilter) {
    return { voices: byLang[langFilter]?.voices || [] };
  }

  return { languages, byLang };
}

async function deepgram(apiKey, langFilter) {
  const res = await fetch("https://api.deepgram.com/v1/models", {
    headers: { Authorization: `Token ${apiKey}` },
  });
  if (!res.ok) throw new Error("Deepgram voice catalog returned HTTP " + res.status);
  const data = await res.json();
  const ttsModels = data.tts || [];

  const byLang = Object.create(null);
  for (const m of ttsModels) {
    // Deepgram returns `languages: ["en"]` or sometimes language inferred from canonical_name suffix
    const langs = Array.isArray(m.languages) && m.languages.length
      ? m.languages
      : [m.canonical_name?.split("-").pop() || "en"];
    for (const code of langs) {
      if (!byLang[code]) {
        byLang[code] = {
          code,
          name: (() => { try { return langNames.of(code); } catch { return code; } })(),
          voices: [],
        };
      }
      const voiceId = m.canonical_name || m.name;
      if (!byLang[code].voices.find((x) => x.id === voiceId)) {
        byLang[code].voices.push({
          id: voiceId,
          name: m.name || voiceId,
          gender: m.metadata?.tags?.find((t) => t === "masculine" || t === "feminine") || "",
          lang: code,
        });
      }
    }
  }

  const languages = Object.values(byLang).sort((a, b) => a.name.localeCompare(b.name));

  if (langFilter) {
    return { voices: byLang[langFilter]?.voices || [] };
  }
  return { languages, byLang };
}

async function inworld(apiKey, langFilter) {
  const res = await fetch("https://api.inworld.ai/tts/v1/voices", {
    headers: { Authorization: `Basic ${apiKey}` },
  });
  if (!res.ok) throw new Error("Inworld voice catalog returned HTTP " + res.status);
  const data = await res.json();
  const voices = data.voices || [];

  const byLang = Object.create(null);
  for (const v of voices) {
    // Each voice has `languages: ["en", "es", ...]`
    const langs = Array.isArray(v.languages) && v.languages.length ? v.languages : ["en"];
    for (const code of langs) {
      if (!byLang[code]) {
        byLang[code] = {
          code,
          name: (() => { try { return langNames.of(code); } catch { return code; } })(),
          voices: [],
        };
      }
      if (!byLang[code].voices.find((x) => x.id === v.voiceId)) {
        byLang[code].voices.push({
          id: v.voiceId,
          name: v.displayName || v.voiceId,
          gender: v.gender || "",
          lang: code,
        });
      }
    }
  }

  const languages = Object.values(byLang).sort((a, b) => a.name.localeCompare(b.name));

  if (langFilter) {
    return { voices: byLang[langFilter]?.voices || [] };
  }
  return { languages, byLang };
}

const fetchers = { elevenlabs, deepgram, inworld };

// The caller must select and authorize an active connection. Never look up a fallback here.
export async function listConnectionVoices(provider, lang, connection) {
  if (!Object.hasOwn(fetchers, provider) || connection?.provider !== provider || !connection.apiKey) {
    throw new Error("An authorized voice catalog connection is required");
  }
  return fetchers[provider](connection.apiKey, lang);
}
