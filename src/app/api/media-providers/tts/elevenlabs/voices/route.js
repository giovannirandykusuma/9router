import { NextResponse } from "next/server";
import { getProviderConnections } from "@/lib/localDb";
import { listConnectionVoices } from "@/lib/connectionVoices.js";

export async function GET(request) {
  try {
    const lang = new URL(request.url).searchParams.get("lang");
    const [connection] = await getProviderConnections({ provider: "elevenlabs", isActive: true });
    if (!connection?.apiKey) return NextResponse.json({ error: "No ElevenLabs connection found" }, { status: 400 });
    return NextResponse.json(await listConnectionVoices("elevenlabs", lang, connection));
  } catch (err) {
    return NextResponse.json({ error: err.message || "Failed to fetch voices" }, { status: 502 });
  }
}
