const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { pathToFileURL } = require("url");

const origCreate = http.createServer.bind(http);

function normalizePeerIp(ip) {
  const s = String(ip || "").trim().toLowerCase();
  return s.startsWith("::ffff:") ? s.slice(7) : s;
}

// Exact IPs (no CIDR) whose forwarding headers are trusted, in addition to loopback.
// Only set this when that address can be reached solely by your reverse proxy.
let trustedProxyCache = { raw: null, set: new Set() };
function trustedProxyIps() {
  const raw = process.env.TRUSTED_PROXY_IPS || "";
  if (raw !== trustedProxyCache.raw) {
    trustedProxyCache = {
      raw,
      set: new Set(raw.split(",").map(normalizePeerIp).filter(Boolean)),
    };
  }
  return trustedProxyCache.set;
}

// Trust forwarding headers only when the TCP peer is a local reverse proxy, or an
// explicitly configured proxy hop (TRUSTED_PROXY_IPS, e.g. the Docker bridge gateway
// 172.17.0.1 when Caddy on the host reaches a published 127.0.0.1 port).
// Direct/public sockets remain keyed by the unspoofable peer address.
function resolveClientIp(socketIp, xRealIp, xff) {
  const peer = normalizePeerIp(socketIp);
  const isTrustedProxy = peer === "127.0.0.1" || peer === "::1" || trustedProxyIps().has(peer);
  const proxyIp = xRealIp || (xff ? String(xff).split(",")[0].trim() : "");
  return isTrustedProxy && proxyIp ? String(proxyIp).trim() : socketIp;
}
module.exports.__resolveClientIp = resolveClientIp;

// Per-process secret proving x-9r-real-ip was stamped below rather than sent by the client.
// A bare `next start` / `next dev` never loads this file, so it cannot produce a matching
// header even though the env var is inherited by child processes. Named like x-9r-cli-token
// so the request-detail header sanitizer redacts it too.
const PEER_TOKEN = crypto.randomBytes(24).toString("hex");
process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;

let backgroundRefreshStarted = false;

function startBackgroundTokenRefreshFromCustomServer() {
  if (backgroundRefreshStarted) return;
  backgroundRefreshStarted = true;
  // Prefer source path (repo / standalone that still has src). Fail-open if missing
  // — initializeApp also starts the same scheduler when the Next app boots.
  const modPath = path.join(__dirname, "src", "sse", "services", "backgroundTokenRefresh.js");
  import(pathToFileURL(modPath).href)
    .then((m) => {
      try {
        m.startBackgroundTokenRefresh();
      } catch (e) {
        console.error("[BackgroundTokenRefresh] start failed:", e && e.message ? e.message : e);
      }
      const stop = () => {
        try {
          m.stopBackgroundTokenRefresh();
        } catch {
          /* ignore */
        }
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    })
    .catch((e) => {
      // Expected in published CLI standalone (src/ not on disk). App bootstrap covers it.
      if (process.env.DEBUG_BACKGROUND_TOKEN_REFRESH) {
        console.error("[BackgroundTokenRefresh] import failed:", e && e.message ? e.message : e);
      }
    });
}

// Strip framework control headers before Next.js sees HTTP or upgrade requests.
function sanitizeRequest(req) {
  const { headers } = req;
  delete headers["x-prerender-revalidate"];
  delete headers["x-prerender-revalidate-if-generated"];
  delete headers["x-middleware-subrequest"];

  const socketIp = req.socket?.remoteAddress || "";
  const isLoopbackProxy = socketIp === "127.0.0.1" || socketIp === "::1" || socketIp === "::ffff:127.0.0.1";
  const viaProxy = !!(headers["x-forwarded-for"] || headers["x-real-ip"]);
  if (!isLoopbackProxy || viaProxy) delete headers["x-9r-cli-token"];
  return { socketIp, viaProxy };
}

// Wrap Next standalone HTTP server: derive client IP from the TCP socket
// (unspoofable) and strip client-supplied forwarding headers so downstream
// rate-limiting keys on the real peer address instead of attacker-controlled XFF.
http.createServer = (...args) => {
  const handler = args.find((a) => typeof a === "function");
  const rest = args.filter((a) => typeof a !== "function");
  if (!handler) return origCreate(...args);
  const wrapped = (req, res) => {
    const { socketIp, viaProxy } = sanitizeRequest(req);
    const xff = req.headers["x-forwarded-for"];
    const xRealIp = req.headers["x-real-ip"];
    const ip = resolveClientIp(socketIp, xRealIp, xff);
    delete req.headers["x-9r-real-ip"];
    delete req.headers["x-forwarded-for"];
    delete req.headers["x-9r-via-proxy"];
    delete req.headers["x-9r-peer-token"];
    req.headers["x-9r-real-ip"] = ip;
    req.headers["x-9r-peer-token"] = PEER_TOKEN;
    if (viaProxy) req.headers["x-9r-via-proxy"] = "1";
    return handler(req, res);
  };
  const server = origCreate(...rest, wrapped);
  server.once("listening", () => {
    startBackgroundTokenRefreshFromCustomServer();
  });
  const origEmit = server.emit;
  // JBR 25 sends h2c upgrades that the HTTP/1.1 server would otherwise close.
  server.emit = function (event, ...eventArgs) {
    const [req, socket, head] = eventArgs;
    if (event === "upgrade") sanitizeRequest(req);
    if (event !== "upgrade" || String(req.headers.upgrade || "").toLowerCase() !== "h2c") {
      return origEmit.call(this, event, ...eventArgs);
    }

    const contentLength = Number(req.headers["content-length"] || 0);
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      socket.destroy();
      return true;
    }
    const chunks = [head];
    let received = head.length;
    const serve = () => {
      // Replay the upgraded request through the existing HTTP/1.1 handler.
      const replay = new http.IncomingMessage(socket);
      Object.assign(replay, { method: req.method, url: req.url, headers: req.headers, complete: true });
      if (received) replay.push(Buffer.concat(chunks, received).subarray(0, contentLength));
      replay.push(null);
      const res = new http.ServerResponse(replay);
      res.shouldKeepAlive = false;
      res.assignSocket(socket);
      res.once("finish", () => socket.end());
      Promise.resolve().then(() => wrapped(replay, res)).catch((error) => {
        console.error("Failed to downgrade h2c request", error);
        socket.destroy();
      });
    };
    if (received >= contentLength) serve();
    else {
      socket.on("data", function readBody(chunk) {
        chunks.push(chunk);
        received += chunk.length;
        if (received < contentLength) return;
        socket.off("data", readBody);
        serve();
      });
      socket.resume();
    }
    delete req.headers.upgrade;
    delete req.headers["http2-settings"];
    req.headers.connection = "close";
    return true;
  };
  return server;
};

const MEMORY_SAMPLE_MS = 1000;
const MEMORY_LOG_MS = 60 * 1000;
const MEMORY_HIGH_LOG_MS = 5 * 1000;
const MEMORY_HIGH_BYTES = 800 * 1024 * 1024;

function readMemory() {
  const usage = process.memoryUsage();
  let swap = 0;
  try {
    const match = /^VmSwap:\s+(\d+) kB/m.exec(fs.readFileSync("/proc/self/status", "utf8"));
    if (match) swap = Number(match[1]) * 1024;
  } catch {
    /* not Linux */
  }
  return { ...usage, swap };
}

// Short spikes get this process OOM-killed, so sample every second. Each minute log that
// minute's largest sample; while memory is high log every 5 s, so a kill leaves a trace.
function createMemorySampler({ read = readMemory, write = console.log, now = () => performance.now() } = {}) {
  const total = (m) => m.rss + m.swap;
  const mb = (bytes) => Math.round(bytes / 1048576);
  let peak = null;
  let minuteStart = now();
  let lastHighLog = -Infinity;
  const log = (label, m) => write(`[MEM] ${label} rss=${mb(m.rss)} swap=${mb(m.swap)} heapUsed=${mb(m.heapUsed)} heapTotal=${mb(m.heapTotal)} external=${mb(m.external)} arrayBuffers=${mb(m.arrayBuffers)} MB`);
  return () => {
    const time = now();
    const current = read();
    // Close the ended minute first: a late callback's sample belongs to the next one.
    if (time - minuteStart >= MEMORY_LOG_MS) {
      if (peak) log("peak", peak);
      peak = null;
      minuteStart += Math.floor((time - minuteStart) / MEMORY_LOG_MS) * MEMORY_LOG_MS;
    }
    if (!peak || total(current) > total(peak)) peak = current;
    if (total(current) >= MEMORY_HIGH_BYTES && time - lastHighLog >= MEMORY_HIGH_LOG_MS) {
      lastHighLog = time;
      log("high", current);
    }
  };
}
module.exports.__createMemorySampler = createMemorySampler;

if (require.main === module) {
  setInterval(createMemorySampler(), MEMORY_SAMPLE_MS).unref();
  const standalone = path.join(__dirname, "server.js");
  if (fs.existsSync(standalone)) {
    require(standalone);
  } else {
    // Repo checkout has no standalone build next to us. `next start` builds its HTTP
    // server in-process, so the wrapper above still sanitizes every request.
    const nextBin = require.resolve("next/dist/bin/next");
    process.argv = [process.argv[0], nextBin, "start", ...process.argv.slice(2)];
    require(nextBin);
  }
}
