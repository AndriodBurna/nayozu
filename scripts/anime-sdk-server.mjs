/**
 * Nayozu — Unified Anime Streaming Server (AnimeSDK + Anivexa API + Kuhi Race & Miruro Fallback)
 *
 * Runs on localhost:4000 (configurable via ANIMESDK_PORT) and mounts:
 * 1. Anivexa provider engine (/map/:id, /episodes/:id, /watch/:provider/:id/:audio/:ep)
 * 2. Kuhi concurrent provider race + EMA latency ranking (/race/:id/:audio/:ep, /extract/:query, /providers/status)
 * 3. AnimeSDK legacy endpoints (/search, /content, /stream ONLY)
 * 4. Hardened v2 HMAC-SHA256 HLS/segment proxy (/proxy) with DNS/redirect SSRF defense & size/timeout limits
 *
 * Run with: npm run sdk:server
 */

import crypto from "node:crypto";
import dns from "node:dns/promises";
import httpNode from "node:http";
import httpsNode from "node:https";
import net from "node:net";
import { Readable } from "node:stream";

// Capture only the minimal config needed by this server into module-scoped closures
// BEFORE scrubbing process.env so untrusted third-party providers cannot read secrets.
const IS_PROD = process.env.NODE_ENV === "production";
const PORT = parseInt(process.env.ANIMESDK_PORT || "4000", 10);
const BIND_HOST = (process.env.ANIMESDK_BIND_HOST || "127.0.0.1").trim() || "127.0.0.1";
const INTERNAL_TOKEN = (process.env.ANIMESDK_INTERNAL_TOKEN || "").trim();
const CONFIGURED_SIGN_SECRET = (process.env.ANIMESDK_SIGN_SECRET || "").trim();
const CONFIGURED_SIGN_SECRET_PREVIOUS = (process.env.ANIMESDK_SIGN_SECRET_PREVIOUS || "").trim();
const CONFIGURED_SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL || "").trim();

const LOOPBACK_BIND_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
if (IS_PROD && !LOOPBACK_BIND_HOSTS.has(BIND_HOST.toLowerCase()) && !INTERNAL_TOKEN) {
  console.error(
    "[AnimeSDK] Refusing to bind to non-loopback host in production without ANIMESDK_INTERNAL_TOKEN configured."
  );
  process.exit(1);
}

// Phase D + Phase 1 audit secret-boundary hardening: scrub sensitive parent environment
// variables (Supabase, Postgres, cloud secrets, HMAC/internal/rate-limit secrets, Redis)
// BEFORE importing third-party scrapers.
const SENSITIVE_ENV_PREFIXES = [
  "SUPABASE_",
  "NEXT_PUBLIC_SUPABASE_",
  "DATABASE_",
  "POSTGRES_",
  "PG",
  "VERCEL_",
  "AWS_",
  "GOOGLE_",
  "OPENAI_",
  "STRIPE_",
  "RESEND_",
  "NEXTAUTH_",
  "RATE_LIMIT_",
  "UPSTASH_",
  "REDIS_",
  "JWT_",
  "COOKIE_",
  "SESSION_",
  "CLOUDFLARE_",
  "FLY_",
  "GITHUB_",
  "ANIMESDK_SIGN_SECRET",
  "ANIMESDK_INTERNAL_TOKEN",
];
for (const key of Object.keys(process.env)) {
  if (SENSITIVE_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    delete process.env[key];
  }
}

const {
  HttpClient,
  AllmangaProvider,
  AnikotoProvider,
  AnimeParadiseProvider,
  GogoanimeProvider,
  MegaPlayProvider,
  startServer,
} = await import("anime-sdk");
const { default: anivexaApi } = await import("../Anivexa-API-main/index.js");
const {
  raceWatch,
  getMergedEpisodes,
  getProvidersStatus,
  resolveAnilistQuery,
  resolveViaMiruroFallback,
  RACE_PROVIDER_ORDER,
} = await import("../Anivexa-API-main/kuhi-race.js");

const MIN_PROD_SECRET_LEN = 32;
const DEFAULT_TTL_SECONDS = 15 * 60;
const MAX_TTL_SECONDS = 60 * 60;
const MAX_URL_LENGTH = 2048;
const MAX_HEADER_PARAM_LENGTH = 2048;
const MAX_REDIRECTS = 5;
const UPSTREAM_TIMEOUT_MS = 15_000;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_SEGMENT_BUFFER_BYTES = 25 * 1024 * 1024;
const MAX_STREAM_BYTES = 100 * 1024 * 1024;

const ALLOWED_PORTS = new Set(["", "80", "443"]);
const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
]);
const BLOCKED_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
  ".nip.io",
  ".sslip.io",
  ".xip.io",
];

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "Referrer-Policy": "no-referrer",
};

const BLOCKED_CONTENT_TYPES = [
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "text/xml",
  "application/xml",
  "application/json",
  "application/ld+json",
  "application/pdf",
  "application/wasm",
  "text/event-stream",
  "multipart/x-mixed-replace",
  "multipart/byteranges",
  "text/css",
];

const SAFE_PASSTHROUGH_CONTENT_TYPES = new Set([
  "video/mp2t",
  "video/mp4",
  "video/webm",
  "video/ogg",
  "video/quicktime",
  "video/x-matroska",
  "audio/mpeg",
  "audio/aac",
  "audio/mp4",
  "audio/ogg",
  "audio/webm",
  "application/mp4",
  "application/octet-stream",
  "binary/octet-stream",
  "application/vnd.apple.mpegurl",
  "application/x-mpegurl",
  "audio/mpegurl",
  "text/vtt",
  "application/x-subrip",
  "text/x-ssa",
  "application/x-ass",
]);

const MAX_REQUEST_URL_LENGTH = 4096;

function parseSafeSingleByteRange(rawRange, maxSpanBytes = MAX_STREAM_BYTES) {
  if (!rawRange || !String(rawRange).trim()) return { ok: true, header: null };
  const trimmed = String(rawRange).trim();
  if (trimmed.length > 64 || trimmed.includes(",")) {
    return { ok: false, reason: "Multi-range or oversized Range header is not supported" };
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) return { ok: false, reason: "Malformed Range header" };
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return { ok: false, reason: "Empty byte range is invalid" };
  if (startStr.length > 15 || endStr.length > 15) return { ok: false, reason: "Byte range exceeds limit" };
  if (startStr && endStr) {
    const start = Number(startStr);
    const end = Number(endStr);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
      return { ok: false, reason: "Invalid byte range bounds" };
    }
    if (end - start + 1 > maxSpanBytes) return { ok: false, reason: "Byte range exceeds maximum size" };
    return { ok: true, header: `bytes=${start}-${end}` };
  }
  if (startStr) {
    const start = Number(startStr);
    return Number.isSafeInteger(start) && start >= 0
      ? { ok: true, header: `bytes=${start}-` }
      : { ok: false, reason: "Invalid start offset" };
  }
  const suffix = Number(endStr);
  return Number.isSafeInteger(suffix) && suffix > 0 && suffix <= maxSpanBytes
    ? { ok: true, header: `bytes=-${suffix}` }
    : { ok: false, reason: "Invalid suffix range" };
}

function sanitizeUpstreamContentLength(raw, maxBytes = MAX_STREAM_BYTES) {
  if (!raw) return { ok: true, value: null };
  const trimmed = String(raw).trim();
  if (!/^\d{1,12}$/.test(trimmed)) return { ok: true, value: null };
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(n) || n < 0) return { ok: true, value: null };
  if (n > maxBytes) return { ok: false, value: null };
  return { ok: true, value: String(n) };
}

function sanitizeUpstreamContentRange(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (trimmed.length > 80) return null;
  const m = /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15}|\*)$/.exec(trimmed);
  if (m) {
    const start = Number(m[1]);
    const end = Number(m[2]);
    const total = m[3] === "*" ? null : Number(m[3]);
    if (start > end || (total !== null && end >= total)) return null;
    return `bytes ${start}-${end}/${m[3]}`;
  }
  const u = /^bytes \*\/(\d{1,15})$/.exec(trimmed);
  return u ? `bytes */${u[1]}` : null;
}

// Bounded in-memory rate limiter for direct sidecar requests
const SIDECAR_RL_MAX_KEYS = 2000;
const sidecarRateStore = new Map();
function checkSidecarRateLimit(key, limit, windowMs = 60_000) {
  const now = Date.now();
  const cutoff = now - windowMs;
  if (!sidecarRateStore.has(key) && sidecarRateStore.size >= SIDECAR_RL_MAX_KEYS) {
    for (const [k, v] of sidecarRateStore.entries()) {
      if (!v.length || v[v.length - 1] <= cutoff) sidecarRateStore.delete(k);
      if (sidecarRateStore.size < SIDECAR_RL_MAX_KEYS) break;
    }
    if (sidecarRateStore.size >= SIDECAR_RL_MAX_KEYS) {
      const oldest = sidecarRateStore.keys().next().value;
      if (oldest !== undefined) sidecarRateStore.delete(oldest);
    }
  }
  const list = (sidecarRateStore.get(key) || []).filter((t) => t > cutoff);
  if (list.length >= limit) {
    sidecarRateStore.set(key, list);
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((list[0] + windowMs - now) / 1000)) };
  }
  list.push(now);
  sidecarRateStore.set(key, list);
  return { allowed: true, retryAfter: 0 };
}

let ephemeralDevSecret = null;

function getProxySecret() {
  if (CONFIGURED_SIGN_SECRET) {
    if (IS_PROD && CONFIGURED_SIGN_SECRET.length < MIN_PROD_SECRET_LEN) return null;
    return CONFIGURED_SIGN_SECRET;
  }
  if (IS_PROD) return null;
  if (!ephemeralDevSecret) {
    ephemeralDevSecret = crypto.randomBytes(32).toString("hex");
    console.warn(
      "[AnimeSDK] ANIMESDK_SIGN_SECRET not set; generated an ephemeral dev-only secret. Set ANIMESDK_SIGN_SECRET (>=32 chars) in .env.local for cross-process signing."
    );
  }
  return ephemeralDevSecret;
}

function getVerificationSecrets() {
  const primary = getProxySecret();
  if (!primary) return [];
  const list = [primary];
  if (
    CONFIGURED_SIGN_SECRET_PREVIOUS &&
    CONFIGURED_SIGN_SECRET_PREVIOUS !== primary &&
    (!IS_PROD || CONFIGURED_SIGN_SECRET_PREVIOUS.length >= MIN_PROD_SECRET_LEN)
  ) {
    list.push(CONFIGURED_SIGN_SECRET_PREVIOUS);
  }
  return list;
}

const FLIX_IMAGE_SEGMENT_XOR_KEY = Uint8Array.from([
  157, 42, 241, 71, 179, 142, 92, 112, 166, 25, 228, 59, 216, 98, 15, 197,
]);

function parseIpv4ToUint32(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function isBlockedIpv4Uint32(ipNum) {
  const a = (ipNum >>> 24) & 0xff;
  const b = (ipNum >>> 16) & 0xff;
  const c = (ipNum >>> 8) & 0xff;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function parseIpv6ToGroups(rawIp) {
  let working = rawIp.split("%")[0].toLowerCase();
  if (!working) return null;
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const v4Num = parseIpv4ToUint32(working.slice(lastColon + 1));
    if (v4Num === null) return null;
    working = `${working.slice(0, lastColon)}:${((v4Num >>> 16) & 0xffff).toString(16)}:${(v4Num & 0xffff).toString(16)}`;
  }
  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const full = halves.length === 2 ? [...left, ...Array(missing).fill("0"), ...right] : left;
  if (full.length !== 8) return null;
  const groups = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(Number.parseInt(g, 16));
  }
  return groups;
}

function isBlockedIpAddress(rawIp) {
  const ip = String(rawIp || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!ip) return true;
  const v = net.isIP(ip.split("%")[0]);
  if (v === 4) {
    const n = parseIpv4ToUint32(ip);
    return n === null ? true : isBlockedIpv4Uint32(n);
  }
  if (v === 6) {
    const g = parseIpv6ToGroups(ip);
    if (!g) return true;
    if (g.every((x) => x === 0)) return true;
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) {
      return true;
    }
    if (
      g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 &&
      ((g[4] === 0 && (g[5] === 0xffff || g[5] === 0)) || (g[4] === 0xffff && g[5] === 0))
    ) {
      return isBlockedIpv4Uint32(((g[6] << 16) | g[7]) >>> 0);
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b) {
      if (g[2] === 0x0001) return true;
      return isBlockedIpv4Uint32(((g[6] << 16) | g[7]) >>> 0);
    }
    if (g[0] === 0x2002 && isBlockedIpv4Uint32(((g[1] << 16) | g[2]) >>> 0)) return true;
    if (g[0] === 0x2001 && (g[1] === 0x0000 || g[1] === 0x0db8 || g[1] === 0x0002 || (g[1] & 0xfff0) === 0x0010 || (g[1] & 0xfff0) === 0x0020)) {
      return true;
    }
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    if ((g[0] & 0xffc0) === 0xfec0) return true;
    if ((g[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

function isPrivateOrLoopbackHost(hostname) {
  const host = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host || /[\s%]/.test(host)) return true;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) return true;
  if (net.isIP(host) !== 0) return isBlockedIpAddress(host);
  if (/^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(host)) return true;
  if (/^(\d+|0x[0-9a-f]+)(\.(\d+|0x[0-9a-f]+)){1,3}$/i.test(host)) return true;
  return false;
}

function validateProxyTargetUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string" || rawUrl.length > MAX_URL_LENGTH) return null;
  if (/[\x00-\x1f\x7f\s\\]/.test(rawUrl)) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username || parsed.password) return null;
  if (!ALLOWED_PORTS.has(parsed.port)) return null;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host || isPrivateOrLoopbackHost(host)) return null;
  if (net.isIP(host) === 0 && !host.includes(".")) return null;
  return parsed;
}

async function assertSafeResolvedHost(hostname) {
  const cleaned = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!cleaned || isPrivateOrLoopbackHost(cleaned)) {
    throw Object.assign(new Error("Target host not permitted"), { status: 403 });
  }
  const ipVer = net.isIP(cleaned);
  if (ipVer !== 0) {
    if (isBlockedIpAddress(cleaned)) {
      throw Object.assign(new Error("Target IP not permitted"), { status: 403 });
    }
    return [{ address: cleaned, family: ipVer === 6 ? 6 : 4 }];
  }
  let records;
  try {
    records = await dns.lookup(cleaned, { all: true, verbatim: true });
  } catch {
    throw Object.assign(new Error("Unable to resolve upstream host"), { status: 502 });
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw Object.assign(new Error("Upstream host resolved to no addresses"), { status: 502 });
  }
  const validated = [];
  for (const rec of records) {
    if (!rec?.address || isBlockedIpAddress(rec.address)) {
      throw Object.assign(new Error("Upstream host resolved to a restricted network address"), { status: 403 });
    }
    validated.push({
      address: rec.address,
      family: rec.family === 6 || net.isIP(rec.address) === 6 ? 6 : 4,
    });
  }
  return validated;
}

function pinnedHttpFetch(parsedUrl, pinned, { method = "GET", headers, signal }) {
  return new Promise((resolve, reject) => {
    const isHttps = parsedUrl.protocol === "https:";
    const transport = isHttps ? httpsNode : httpNode;
    const port = parsedUrl.port ? Number.parseInt(parsedUrl.port, 10) : isHttps ? 443 : 80;
    const rawHost = parsedUrl.hostname.replace(/^\[|\]$/g, "");
    const isIpLiteral = net.isIP(rawHost) !== 0;
    const pinnedLookup = (_hostname, lookupOpts, callback) => {
      const cb = typeof lookupOpts === "function" ? lookupOpts : callback;
      const opts = typeof lookupOpts === "object" && lookupOpts !== null ? lookupOpts : {};
      if (!cb) return;
      if (opts.all) cb(null, [{ address: pinned.address, family: pinned.family }]);
      else cb(null, pinned.address, pinned.family);
    };

    const req = transport.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method,
        headers: { ...headers, Host: parsedUrl.host },
        lookup: pinnedLookup,
        ...(isHttps
          ? {
              rejectUnauthorized: true,
              ...(isIpLiteral ? {} : { servername: parsedUrl.hostname }),
            }
          : {}),
      },
      (res) => {
        const status = res.statusCode ?? 502;
        const webHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) v.forEach((item) => webHeaders.append(k, item));
          else webHeaders.set(k, v);
        }
        if (method === "HEAD" || status === 204 || status === 205 || status === 304 || (status >= 300 && status < 400)) {
          res.resume();
          resolve(new Response(null, { status, headers: webHeaders }));
          return;
        }
        res.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
          const timeoutErr = new Error("Upstream read timed out");
          timeoutErr.name = "TimeoutError";
          res.destroy(timeoutErr);
        });
        resolve(new Response(Readable.toWeb(res), { status, headers: webHeaders }));
      }
    );

    req.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
      const timeoutErr = new Error("Upstream connection timed out");
      timeoutErr.name = "TimeoutError";
      req.destroy(timeoutErr);
    });

    const onAbort = () => {
      const abortErr = new Error("Upstream request aborted");
      abortErr.name = signal?.reason instanceof Error && signal.reason.name === "TimeoutError" ? "TimeoutError" : "AbortError";
      req.destroy(abortErr);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      req.once("close", () => signal.removeEventListener("abort", onAbort));
    }
    req.once("error", reject);
    req.end();
  });
}

function computeProxySignature(targetUrl, hParam, exp, secret, method = "GET") {
  const normalizedH = hParam || "";
  const canonical = `v2\n${method.toUpperCase()}\n${exp}\n${targetUrl.length}:${targetUrl}\n${normalizedH.length}:${normalizedH}`;
  return crypto.createHmac("sha256", secret).update(canonical).digest("hex");
}

function timingSafeEquals(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyProxySignature(targetUrl, hParam, expParam, sig, method = "GET") {
  const secrets = getVerificationSecrets();
  if (secrets.length === 0) return { ok: false, status: 503, error: "Proxy signing secret is not configured" };
  if (!sig || !/^[0-9a-f]{64}$/i.test(sig)) return { ok: false, status: 401, error: "Invalid or missing proxy signature" };
  if (!expParam || !/^\d{10,12}$/.test(expParam)) return { ok: false, status: 401, error: "Invalid proxy signature expiration" };
  const exp = Number.parseInt(expParam, 10);
  const now = Math.floor(Date.now() / 1000);
  if (exp < now) return { ok: false, status: 401, error: "Proxy signature has expired" };
  if (exp > now + MAX_TTL_SECONDS + 60) return { ok: false, status: 401, error: "Invalid proxy signature expiration" };

  const canonicalMethod = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  const normalizedSig = sig.toLowerCase();
  for (const secret of secrets) {
    const expected = computeProxySignature(targetUrl, hParam, exp, secret, canonicalMethod);
    if (timingSafeEquals(normalizedSig, expected)) return { ok: true };
  }
  return { ok: false, status: 401, error: "Invalid or missing proxy signature" };
}

function getSanitizedHost(rawUrl) {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return "unknown-host";
  }
}

function buildSignedProxyUrl(proxyBase, targetUrl, hParam, secret) {
  const exp = Math.floor(Date.now() / 1000) + DEFAULT_TTL_SECONDS;
  const sig = computeProxySignature(targetUrl, hParam, exp, secret, "GET");
  const parts = [`url=${encodeURIComponent(targetUrl)}`];
  if (hParam) parts.push(`h=${encodeURIComponent(hParam)}`);
  parts.push(`exp=${exp}`);
  parts.push(`sig=${sig}`);
  return `${proxyBase}?${parts.join("&")}`;
}

function isSafeHeaderValue(val, maxLen) {
  return typeof val === "string" && val.length > 0 && val.length <= maxLen && !/[\r\n\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(val);
}

function parseAllowedUpstreamHeaders(hParam) {
  const headers = {};
  let flixKey = null;
  if (!hParam) return { headers, flixKey };
  if (hParam.length > MAX_HEADER_PARAM_LENGTH) {
    throw Object.assign(new Error("Header payload exceeds maximum size"), { status: 400 });
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(hParam, "base64").toString("utf8"));
  } catch {
    return { headers, flixKey };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { headers, flixKey };

  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v !== "string") continue;
    const lower = k.toLowerCase();
    if (k === "__flixKey") {
      if (isSafeHeaderValue(v, 256) && /^[A-Za-z0-9+/=_-]+$/.test(v)) flixKey = v;
    } else if (lower === "referer" && isSafeHeaderValue(v, 512) && validateProxyTargetUrl(v)) {
      headers.Referer = v;
    } else if (lower === "origin" && isSafeHeaderValue(v, 256)) {
      const originParsed = validateProxyTargetUrl(v);
      if (originParsed) headers.Origin = originParsed.origin;
    } else if (lower === "user-agent" && isSafeHeaderValue(v, 256)) {
      headers["User-Agent"] = v;
    } else if (lower === "accept-language" && isSafeHeaderValue(v, 64)) {
      headers["Accept-Language"] = v;
    }
  }
  return { headers, flixKey };
}

function isBlockedContentType(ct) {
  const mime = String(ct || "").split(";")[0].trim().toLowerCase();
  return Boolean(mime && BLOCKED_CONTENT_TYPES.some((b) => mime === b || mime.includes(b)));
}

function resolveSafeMediaContentType(upstreamCt, cleanUrl) {
  const mime = String(upstreamCt || "").split(";")[0].trim().toLowerCase();
  if (isBlockedContentType(mime)) return null;
  if (cleanUrl.endsWith(".vtt") || cleanUrl.includes("/captions") || cleanUrl.includes("captions?")) {
    return !mime || mime === "text/vtt" || mime === "text/plain" || mime === "application/octet-stream"
      ? "text/vtt; charset=utf-8"
      : null;
  }
  if (cleanUrl.endsWith(".srt") || cleanUrl.endsWith(".ass") || cleanUrl.endsWith(".ssa")) {
    return !mime ||
      mime === "text/plain" ||
      mime === "text/srt" ||
      mime === "application/x-subrip" ||
      mime === "application/octet-stream" ||
      SAFE_PASSTHROUGH_CONTENT_TYPES.has(mime)
      ? "text/plain; charset=utf-8"
      : null;
  }
  if (cleanUrl.endsWith(".ts") || cleanUrl.includes("/ts")) {
    return !mime || mime.startsWith("video/") || mime === "application/octet-stream" || mime === "binary/octet-stream" || mime.startsWith("image/")
      ? "video/mp2t"
      : null;
  }
  if (cleanUrl.endsWith(".mp4") || cleanUrl.endsWith(".m4s")) {
    return !mime || mime.startsWith("video/") || mime.startsWith("audio/") || mime === "application/mp4" || mime === "application/octet-stream"
      ? "video/mp4"
      : null;
  }
  if (SAFE_PASSTHROUGH_CONTENT_TYPES.has(mime) || mime.startsWith("video/") || mime.startsWith("audio/")) {
    return mime;
  }
  if (!mime || mime === "image/png" || mime === "image/jpeg" || mime === "image/webp" || mime === "image/gif") {
    return "application/octet-stream";
  }
  return null;
}

async function fetchWithSafeRedirects(initialUrl, headers, signal, method = "GET") {
  const combinedSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(5 * 60 * 1000)])
    : AbortSignal.timeout(5 * 60 * 1000);

  let currentUrl = initialUrl;
  let currentHeaders = { ...headers };
  const visitedUrls = new Set();

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = validateProxyTargetUrl(currentUrl);
    if (!parsed) {
      throw Object.assign(new Error("Target URL not permitted"), { status: 403 });
    }
    const canonicalCurrent = parsed.toString();
    if (visitedUrls.has(canonicalCurrent)) {
      throw Object.assign(new Error("Upstream redirect loop detected"), { status: 502 });
    }
    visitedUrls.add(canonicalCurrent);

    const resolvedRecords = await assertSafeResolvedHost(parsed.hostname);
    const pinnedRecord = resolvedRecords[0];

    let res;
    try {
      res = await pinnedHttpFetch(parsed, pinnedRecord, {
        method,
        headers: currentHeaders,
        signal: combinedSignal,
      });
    } catch (err) {
      const isTimeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      throw Object.assign(new Error(isTimeout ? "Upstream timed out" : "Upstream fetch failed"), {
        status: isTimeout ? 504 : 502,
      });
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location || hop === MAX_REDIRECTS) {
        throw Object.assign(new Error("Upstream redirect rejected"), { status: 502 });
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, parsed);
      } catch {
        throw Object.assign(new Error("Malformed redirect URL"), { status: 502 });
      }
      if (parsed.protocol === "https:" && nextUrl.protocol === "http:") {
        throw Object.assign(new Error("HTTPS to HTTP redirect downgrade is not permitted"), { status: 403 });
      }
      if (visitedUrls.has(nextUrl.toString())) {
        throw Object.assign(new Error("Upstream redirect loop detected"), { status: 502 });
      }
      if (nextUrl.origin !== parsed.origin) {
        const copy = { ...currentHeaders };
        delete copy.Origin;
        delete copy.Cookie;
        delete copy.Authorization;
        delete copy["Proxy-Authorization"];
        currentHeaders = copy;
      }
      currentUrl = nextUrl.toString();
      continue;
    }

    return { response: res, finalUrl: canonicalCurrent };
  }
  throw Object.assign(new Error("Too many redirects"), { status: 502 });
}

async function readBodyWithLimit(response, maxBytes) {
  const cl = Number.parseInt(response.headers.get("content-length") || "", 10);
  if (Number.isFinite(cl) && cl > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error("Upstream response exceeds size limit"), { status: 413 });
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw Object.assign(new Error("Upstream response exceeds size limit"), { status: 413 });
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

function decryptFlixCloudManifest(rawText, playlistKey) {
  const text = String(rawText || "").trim();
  if (text.startsWith("#EXTM3U") || !playlistKey) return text;
  try {
    const key = Buffer.from(playlistKey, "base64");
    if (!key.length) return text;
    const payload = Buffer.from(text, "base64");
    const out = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) {
      out[i] = payload[i] ^ key[i % key.length];
    }
    const decoded = out.toString("utf8").trim();
    if (decoded.startsWith("#EXTM3U")) return decoded;
  } catch {}
  return text;
}

function unwrapFlixImageSegment(bodyBuffer) {
  let offset = 0;
  let needsXor = false;
  const isWebp =
    bodyBuffer.length > 12 &&
    bodyBuffer[0] === 0x52 && bodyBuffer[1] === 0x49 && bodyBuffer[2] === 0x46 && bodyBuffer[3] === 0x46 &&
    bodyBuffer[8] === 0x57 && bodyBuffer[9] === 0x45 && bodyBuffer[10] === 0x42 && bodyBuffer[11] === 0x50;
  const isPng =
    bodyBuffer.length > 8 &&
    bodyBuffer[0] === 0x89 && bodyBuffer[1] === 0x50 && bodyBuffer[2] === 0x4e && bodyBuffer[3] === 0x47 &&
    bodyBuffer[4] === 0x0d && bodyBuffer[5] === 0x0a && bodyBuffer[6] === 0x1a && bodyBuffer[7] === 0x0a;
  if (isWebp) {
    offset = 12;
    needsXor = bodyBuffer[offset] !== 0x47;
  } else if (isPng) {
    offset = 8;
    needsXor = bodyBuffer[offset] !== 0x47;
  }
  if (!offset) return { body: bodyBuffer, unwrapped: false };
  const out = Buffer.from(bodyBuffer.subarray(offset));
  if (needsXor) {
    for (let i = 0; i < out.length; i++) {
      out[i] ^= FLIX_IMAGE_SEGMENT_XOR_KEY[i % FLIX_IMAGE_SEGMENT_XOR_KEY.length];
    }
  }
  return { body: out, unwrapped: true };
}

function rewriteHlsManifest(manifest, baseUrl, proxyBase, hParam, secret) {
  const wrap = (uri) => {
    let abs;
    try {
      abs = new URL(uri, baseUrl).href;
    } catch {
      return "# blocked-invalid-uri";
    }
    if (!validateProxyTargetUrl(abs)) {
      return "# blocked-unsafe-uri";
    }
    return buildSignedProxyUrl(proxyBase, abs, hParam, secret);
  };

  return manifest
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return trimmed.replace(/URI=(["'])(.*?)\1/g, (_, quote, uri) => `URI=${quote}${wrap(uri)}${quote}`);
      }
      return wrap(trimmed);
    })
    .join("\n");
}

function buildCorsHeaders(reqOrigin) {
  const headers = {
    ...SECURITY_HEADERS,
    "Access-Control-Allow-Methods": "GET, OPTIONS, HEAD",
    "Access-Control-Allow-Headers": "Range, Accept",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type",
    Vary: "Origin",
  };
  const allowed = new Set(
    IS_PROD ? [] : ["http://localhost:3000", "http://127.0.0.1:3000"]
  );
  if (CONFIGURED_SITE_URL) {
    try {
      allowed.add(new URL(CONFIGURED_SITE_URL).origin);
    } catch {}
  }
  if (reqOrigin && allowed.has(reqOrigin)) {
    headers["Access-Control-Allow-Origin"] = reqOrigin;
  }
  return headers;
}

function sendJson(res, status, data, extraHeaders = {}) {
  if (res.headersSent) return;
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, {
    ...extraHeaders,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
  });
  res.end(body);
}

async function pipeWebResponse(webRes, res, extraHeaders = {}) {
  let buf = await readBodyWithLimit(webRes, MAX_MANIFEST_BYTES);
  const ct = webRes.headers.get("content-type") || "application/json; charset=utf-8";
  // Never expose raw upstream stack traces or raw HTML/body dumps to callers
  if (webRes.status >= 400 && ct.toLowerCase().includes("json")) {
    try {
      const parsed = JSON.parse(buf.toString("utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        delete parsed.stack;
        delete parsed["Raw-ERROR"];
        delete parsed.debug;
        buf = Buffer.from(JSON.stringify(parsed), "utf8");
      }
    } catch {
      buf = Buffer.from(JSON.stringify({ error: "Provider request failed" }), "utf8");
    }
  }
  res.writeHead(webRes.status, {
    ...extraHeaders,
    "Content-Type": isBlockedContentType(ct) ? "application/json; charset=utf-8" : ct,
    "Content-Length": buf.length,
  });
  res.end(buf);
}

function normalizeFetchHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders) return out;
  if (rawHeaders instanceof Headers) {
    rawHeaders.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(rawHeaders)) {
    for (const entry of rawHeaders) {
      if (Array.isArray(entry) && entry.length >= 2) {
        out[String(entry[0])] = String(entry[1]);
      }
    }
    return out;
  }
  if (typeof rawHeaders === "object") {
    for (const [key, value] of Object.entries(rawHeaders)) {
      if (value !== undefined && value !== null) {
        out[key] = String(value);
      }
    }
  }
  return out;
}

/**
 * Hardened HttpClient subclass for legacy anime-sdk providers:
 * - Disables anime-sdk's built-in `curlFetch()` shell fallback (`child_process.execSync`),
 *   eliminating OS command injection via provider URLs/headers/query inputs.
 * - Rejects private/loopback/metadata SSRF target URLs and enforces DNS-pinned safe
 *   redirect validation (`fetchWithSafeRedirects` for GET/HEAD, DNS check + `redirect: "error"`
 *   for requests carrying a body or non-GET/HEAD methods).
 */
class SafeHttpClient extends HttpClient {
  constructor(config = {}) {
    super({
      timeoutMs: 4_500,
      retry: {
        maxAttempts: 1,
        initialDelayMs: 200,
        maxDelayMs: 800,
      },
      ...config,
    });
  }
  async curlFetch() {
    throw new Error("Shell curlFetch fallback is disabled for security");
  }
  async fetch(url, init = {}) {
    const parsed = validateProxyTargetUrl(String(url));
    if (!parsed) {
      throw new Error("Blocked unsafe provider fetch URL");
    }
    const signal = init?.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)])
      : AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
    const method = String(init?.method || "GET").toUpperCase();
    const hasBody = init?.body !== undefined && init?.body !== null;

    if ((method === "GET" || method === "HEAD") && !hasBody) {
      const headers = normalizeFetchHeaders(init?.headers);
      const { response } = await fetchWithSafeRedirects(
        parsed.toString(),
        headers,
        signal,
        method
      );
      return response;
    }

    await assertSafeResolvedHost(parsed.hostname);
    return globalThis.fetch(parsed.toString(), {
      ...init,
      redirect: "error",
      signal,
    });
  }
}

console.log("[AnimeSDK] Initializing unified streaming engine (Anivexa + Kuhi Race + AnimeSDK)...");
const http = new SafeHttpClient();

const sdkProviders = [
  new AllmangaProvider(http),
  new AnikotoProvider(http),
  new AnimeParadiseProvider(http),
  new GogoanimeProvider(http),
  new MegaPlayProvider(http),
];

const ALLOWED_LEGACY_SDK_PATHS = new Set(["/search", "/content", "/stream"]);

console.log(
  `[AnimeSDK] Registered ${RACE_PROVIDER_ORDER.length} Anivexa/Kuhi providers + ${sdkProviders.length} AnimeSDK providers`
);

// Extract legacy anime-sdk request handler without keeping an unbound 0.0.0.0 socket open
const tempSdkServer = startServer({
  providers: sdkProviders,
  port: 0,
  proxy: false,
});
const originalListeners = tempSdkServer.listeners("request").slice();
tempSdkServer.removeAllListeners("request");
tempSdkServer.close();

const sdkServer = httpNode.createServer();
sdkServer.headersTimeout = 10_000;
sdkServer.requestTimeout = 30_000;

sdkServer.on("request", async (req, res) => {
  const corsHeaders = buildCorsHeaders(req.headers.origin);

  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "Method not allowed" }, corsHeaders);
      return;
    }

    if ((req.url || "").length > MAX_REQUEST_URL_LENGTH) {
      sendJson(res, 414, { error: "Request URI too long" }, corsHeaders);
      return;
    }

    let url;
    try {
      url = new URL(req.url ?? "/", `http://${BIND_HOST}:${PORT}`);
    } catch {
      sendJson(res, 400, { error: "Malformed request URL" }, corsHeaders);
      return;
    }
    const pathname = url.pathname;

    // Optional internal shared-secret guard for server-to-sidecar routes when ANIMESDK_INTERNAL_TOKEN is set
    if (INTERNAL_TOKEN && pathname !== "/proxy") {
      const providedToken = String(req.headers["x-animesdk-token"] || "").trim();
      if (!timingSafeEquals(providedToken, INTERNAL_TOKEN)) {
        sendJson(res, 401, { error: "Unauthorized internal sidecar request" }, corsHeaders);
        return;
      }
    }

    // Bounded per-peer rate limit on sidecar endpoints so direct access cannot bypass Next.js limits
    if (pathname !== "/health" && pathname !== "/healthz") {
      const peerKey = `${pathname === "/proxy" ? "proxy" : "api"}:${req.socket?.remoteAddress || "local"}`;
      const rl = checkSidecarRateLimit(peerKey, pathname === "/proxy" ? 300 : 60, 60_000);
      if (!rl.allowed) {
        sendJson(res, 429, { error: "Too many requests" }, { ...corsHeaders, "Retry-After": String(rl.retryAfter) });
        return;
      }
    }

    // 1. Unified Health Check
    if (pathname === "/health" || pathname === "/healthz") {
      sendJson(
        res,
        200,
        {
          status: "ok",
          name: "Nayozu Unified Anime Engine",
          uptime: Math.round(process.uptime()),
          anivexaProviders: RACE_PROVIDER_ORDER,
          sdkProviders: sdkProviders.map((p) => p.id),
          latencyRanking: getProvidersStatus().providers,
        },
        corsHeaders
      );
      return;
    }

    // 2. Kuhi Provider Latency Status
    if (pathname === "/providers/status") {
      sendJson(res, 200, getProvidersStatus(), corsHeaders);
      return;
    }

    // 3. Kuhi Concurrent Race Endpoint: GET /race/:anilistId/:audio/:ep?provider=...
    const raceMatch = pathname.match(/^\/race\/(\d{1,10})\/(sub|dub)\/(\d{1,4})\/?$/i);
    if (raceMatch) {
      const [, anilistId, audio, epStr] = raceMatch;
      const epNum = Math.min(Math.max(Number(epStr) || 1, 1), 5000);
      const preferred = url.searchParams.get("provider");
      const onlyProvider =
        preferred && preferred !== "auto" && RACE_PROVIDER_ORDER.includes(preferred)
          ? preferred
          : null;

      try {
        let winner = await raceWatch(anilistId, audio.toLowerCase(), epNum, {
          preferredProvider: preferred,
          onlyProvider,
        });
        if (!winner && !onlyProvider) {
          winner = await resolveViaMiruroFallback(anilistId, audio.toLowerCase(), epNum);
        }
        if (!winner) {
          sendJson(res, 404, { error: "No working streams found" }, corsHeaders);
          return;
        }
        sendJson(res, 200, winner, corsHeaders);
      } catch {
        sendJson(res, 500, { error: "Stream race failed" }, corsHeaders);
      }
      return;
    }

    // 4. Kuhi /extract/:query endpoint
    const extractMatch = pathname.match(/^\/extract\/([^/]+)\/?$/i);
    if (extractMatch) {
      let rawQuery;
      try {
        rawQuery = decodeURIComponent(extractMatch[1]).replace(/[\x00-\x1f\x7f]/g, "").trim();
      } catch {
        sendJson(res, 400, { error: "Malformed query encoding" }, corsHeaders);
        return;
      }
      if (!rawQuery || rawQuery.length > 200) {
        sendJson(res, 400, { error: "Invalid query parameter" }, corsHeaders);
        return;
      }

      const epParam = url.searchParams.get("ep");
      const audio =
        url.searchParams.get("dub") === "true" || url.searchParams.get("audio") === "dub"
          ? "dub"
          : "sub";
      const provider = url.searchParams.get("provider");

      try {
        const resolved = await resolveAnilistQuery(rawQuery);
        const mediaFormat = String(resolved?.media?.format || "").toUpperCase();

        // Keep movies strictly separated from episodic scraping routes
        if (mediaFormat === "MOVIE") {
          sendJson(
            res,
            404,
            {
              anilist_id: resolved.anilistId,
              title: resolved.title,
              format: "MOVIE",
              error:
                "Movie playback is not supported through episodic Anivexa/AnimeSDK scrapers.",
              streams: [],
              subtitles: [],
            },
            corsHeaders
          );
          return;
        }

        let clientClosed = false;
        req.on("close", () => {
          if (!res.writableEnded) clientClosed = true;
        });

        let signalRaceFinished;
        const raceFinished = new Promise((resolve) => {
          signalRaceFinished = resolve;
        });

        const mergedPromise = Promise.race([
          getMergedEpisodes(resolved.anilistId).catch(() => ({
            providers: [],
            episodes: { sub: [], dub: [] },
          })),
          raceFinished.then(
            () =>
              new Promise((resolve) =>
                setTimeout(
                  () => resolve({ providers: [], episodes: { sub: [], dub: [] } }),
                  800
                )
              )
          ),
          new Promise((resolve) =>
            setTimeout(
              () => resolve({ providers: [], episodes: { sub: [], dub: [] } }),
              4_000
            )
          ),
        ]);

        if (epParam !== null) {
          const epNum = Math.min(Math.max(Number(epParam) || 1, 1), 5000);
          const onlyProvider =
            provider && provider !== "auto" && RACE_PROVIDER_ORDER.includes(provider)
              ? provider
              : null;
          const racePromise = (async () => {
            try {
              let winner = await raceWatch(resolved.anilistId, audio, epNum, {
                preferredProvider: provider,
                onlyProvider,
              });
              if (!winner && !onlyProvider && !clientClosed) {
                winner = await resolveViaMiruroFallback(resolved.anilistId, audio, epNum, 3_500);
              }
              return winner;
            } finally {
              signalRaceFinished();
            }
          })();

          const [winner, merged] = await Promise.all([racePromise, mergedPromise]);
          if (clientClosed) {
            return;
          }
          sendJson(
            res,
            winner ? 200 : 404,
            {
              anilist_id: resolved.anilistId,
              title: resolved.title,
              episode: epNum,
              audio,
              provider: winner?.provider ?? null,
              streams: winner?.streams ?? [],
              subtitles: winner?.subtitles ?? [],
              episodes: merged.episodes,
            },
            corsHeaders
          );
          return;
        }

        const merged = await mergedPromise;
        sendJson(
          res,
          200,
          {
            anilist_id: resolved.anilistId,
            title: resolved.title,
            providers: merged.providers,
            episodes: merged.episodes,
          },
          corsHeaders
        );
      } catch {
        sendJson(res, 500, { error: "Extraction failed" }, corsHeaders);
      }
      return;
    }

    // 5. Restricted Anivexa Routes (/map/*, /episodes/*, /watch/* only; strip ?verify=1 SSRF probe)
    if (
      pathname.startsWith("/map/") ||
      pathname.startsWith("/episodes/") ||
      pathname.startsWith("/watch/")
    ) {
      try {
        const sanitizedUrl = new URL(url.toString());
        sanitizedUrl.searchParams.delete("verify");
        const webReq = new Request(sanitizedUrl.toString(), { method: "GET" });
        const webRes = await anivexaApi.fetch(webReq);
        await pipeWebResponse(webRes, res, corsHeaders);
      } catch {
        sendJson(res, 500, { error: "Provider request failed" }, corsHeaders);
      }
      return;
    }

    // 6. Hardened /proxy Route (v2 HMAC + exp + DNS/redirect SSRF + content-type + size limits)
    if (pathname === "/proxy") {
      const q = url.searchParams;
      for (const param of ["url", "h", "exp", "sig"]) {
        if (q.getAll(param).length > 1) {
          sendJson(res, 400, { error: `Duplicate '${param}' query parameter is not permitted` }, corsHeaders);
          return;
        }
      }
      const targetUrl = q.get("url");
      const hParam = q.get("h");
      const expParam = q.get("exp");
      const sig = q.get("sig");

      if (!targetUrl) {
        sendJson(res, 400, { error: "Missing required 'url' parameter" }, corsHeaders);
        return;
      }

      const host = getSanitizedHost(targetUrl);
      if (!validateProxyTargetUrl(targetUrl)) {
        console.warn(`[AnimeSDK Proxy] 403 Forbidden: Host [${host}] rejected by SSRF guard`);
        sendJson(res, 403, { error: "Target URL is not permitted" }, corsHeaders);
        return;
      }

      const sigCheck = verifyProxySignature(targetUrl, hParam, expParam, sig, req.method);
      if (!sigCheck.ok) {
        console.warn(`[AnimeSDK Proxy] ${sigCheck.status} signature check failed for host [${host}]`);
        sendJson(res, sigCheck.status, { error: sigCheck.error }, corsHeaders);
        return;
      }

      let parsedAllowed;
      try {
        parsedAllowed = parseAllowedUpstreamHeaders(hParam);
      } catch (err) {
        sendJson(res, err?.status || 400, { error: "Invalid header payload" }, corsHeaders);
        return;
      }

      const upstreamHeaders = {
        Accept: "*/*",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
        "Accept-Encoding": "identity",
        ...parsedAllowed.headers,
      };
      const flixKey = parsedAllowed.flixKey;

      const parsedRange = parseSafeSingleByteRange(req.headers.range, MAX_STREAM_BYTES);
      if (!parsedRange.ok) {
        sendJson(res, 416, { error: parsedRange.reason }, corsHeaders);
        return;
      }
      if (parsedRange.header) {
        upstreamHeaders.Range = parsedRange.header;
      }

      const abortCtrl = new AbortController();
      req.on("close", () => abortCtrl.abort());

      let upstream;
      let finalUrl;
      try {
        const fetched = await fetchWithSafeRedirects(targetUrl, upstreamHeaders, abortCtrl.signal, req.method);
        upstream = fetched.response;
        finalUrl = fetched.finalUrl;
      } catch (fetchErr) {
        console.error(`[AnimeSDK Proxy] Upstream error for host [${host}]`);
        sendJson(res, fetchErr?.status || 502, { error: fetchErr?.message || "Upstream fetch failed" }, corsHeaders);
        return;
      }

      if (upstream.status === 416) {
        await upstream.body?.cancel().catch(() => {});
        const safeCr = sanitizeUpstreamContentRange(upstream.headers.get("content-range"));
        sendJson(
          res,
          416,
          { error: "Requested byte range is not satisfiable" },
          { ...corsHeaders, ...(safeCr ? { "Content-Range": safeCr } : {}) }
        );
        return;
      }

      if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => {});
        console.warn(`[AnimeSDK Proxy] Upstream HTTP ${upstream.status} from host [${host}]`);
        sendJson(
          res,
          upstream.status === 404 ? 404 : 502,
          { error: upstream.status === 404 ? "Upstream media not found" : "Upstream media unavailable" },
          corsHeaders
        );
        return;
      }

      const ct = upstream.headers.get("content-type") ?? "";
      const cleanUrl = finalUrl.split("?")[0].toLowerCase();
      const isHls =
        ct.toLowerCase().includes("mpegurl") ||
        cleanUrl.endsWith(".m3u8") ||
        Boolean(flixKey && cleanUrl.includes("playlist"));

      if (req.method === "HEAD") {
        const safeHeadCt = isHls
          ? "application/vnd.apple.mpegurl; charset=utf-8"
          : resolveSafeMediaContentType(ct, cleanUrl);
        if (!safeHeadCt || (isHls && isBlockedContentType(ct) && !flixKey)) {
          sendJson(res, 415, { error: "Upstream returned disallowed content type" }, corsHeaders);
          return;
        }
        const headCl = sanitizeUpstreamContentLength(upstream.headers.get("content-length"), MAX_STREAM_BYTES);
        if (!headCl.ok) {
          sendJson(res, 413, { error: "Upstream response exceeds size limit" }, corsHeaders);
          return;
        }
        const headHeaders = {
          ...corsHeaders,
          "Content-Type": safeHeadCt,
          "Accept-Ranges": upstream.headers.get("accept-ranges")?.trim().toLowerCase() === "none" ? "none" : "bytes",
        };
        if (headCl.value && !isHls) headHeaders["Content-Length"] = headCl.value;
        const headCr = sanitizeUpstreamContentRange(upstream.headers.get("content-range"));
        if (headCr) headHeaders["Content-Range"] = headCr;
        res.writeHead(upstream.status, headHeaders);
        res.end();
        return;
      }

      // Fixed local proxyBase — never trust Host or X-Forwarded-Proto headers
      const proxyBase = `http://127.0.0.1:${PORT}/proxy`;

      if (isHls) {
        if (isBlockedContentType(ct) && !flixKey) {
          await upstream.body?.cancel().catch(() => {});
          sendJson(res, 415, { error: "Upstream returned disallowed content type" }, corsHeaders);
          return;
        }
        const rawBuf = await readBodyWithLimit(upstream, MAX_MANIFEST_BYTES);
        const decrypted = decryptFlixCloudManifest(rawBuf.toString("utf8"), flixKey);
        if (!decrypted.startsWith("#EXTM3U")) {
          sendJson(res, 502, { error: "Upstream response is not a valid HLS manifest" }, corsHeaders);
          return;
        }
        const secret = getProxySecret();
        if (!secret) {
          sendJson(res, 503, { error: "Proxy signing secret is not configured" }, corsHeaders);
          return;
        }
        const rewritten = rewriteHlsManifest(decrypted, finalUrl, proxyBase, hParam, secret);
        const buf = Buffer.from(rewritten, "utf8");
        res.writeHead(upstream.status, {
          ...corsHeaders,
          "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Length": buf.length,
        });
        res.end(buf);
        return;
      }

      const mightBeFlixImageSegment =
        cleanUrl.endsWith(".png") ||
        cleanUrl.endsWith(".webp") ||
        ct.toLowerCase().includes("image/png") ||
        ct.toLowerCase().includes("image/webp");

      if (
        mightBeFlixImageSegment &&
        (flixKey || host.includes("flix") || upstreamHeaders.Referer?.includes("flix"))
      ) {
        const rawBuf = await readBodyWithLimit(upstream, MAX_SEGMENT_BUFFER_BYTES);
        const { body, unwrapped } = unwrapFlixImageSegment(rawBuf);
        const resolvedCt = unwrapped ? "video/mp2t" : resolveSafeMediaContentType(ct, cleanUrl);
        if (!resolvedCt) {
          sendJson(res, 415, { error: "Upstream returned disallowed content type" }, corsHeaders);
          return;
        }
        res.writeHead(upstream.status, {
          ...corsHeaders,
          "Content-Type": resolvedCt,
          "Content-Length": body.length,
        });
        res.end(body);
        return;
      }

      const safeContentType = resolveSafeMediaContentType(ct, cleanUrl);
      if (!safeContentType) {
        await upstream.body?.cancel().catch(() => {});
        sendJson(res, 415, { error: "Upstream returned disallowed content type" }, corsHeaders);
        return;
      }

      const safeCl = sanitizeUpstreamContentLength(upstream.headers.get("content-length"), MAX_STREAM_BYTES);
      if (!safeCl.ok) {
        await upstream.body?.cancel().catch(() => {});
        sendJson(res, 413, { error: "Upstream response exceeds size limit" }, corsHeaders);
        return;
      }

      const outHeaders = {
        ...corsHeaders,
        "Content-Type": safeContentType,
        "Accept-Ranges": upstream.headers.get("accept-ranges")?.trim().toLowerCase() === "none" ? "none" : "bytes",
      };
      if (safeCl.value) outHeaders["Content-Length"] = safeCl.value;
      const safeCr = sanitizeUpstreamContentRange(upstream.headers.get("content-range"));
      if (safeCr) outHeaders["Content-Range"] = safeCr;

      res.writeHead(upstream.status, outHeaders);
      if (upstream.body) {
        const readable = Readable.fromWeb(upstream.body);
        let transferred = 0;
        readable.on("data", (chunk) => {
          transferred += chunk.length;
          if (transferred > MAX_STREAM_BYTES) {
            readable.destroy(new Error("Stream exceeded size limit"));
            res.destroy();
          }
        });
        readable.on("error", () => {
          if (!res.writableEnded) res.destroy();
        });
        res.on("close", () => readable.destroy());
        readable.pipe(res);
      } else {
        res.end();
      }
      return;
    }

    // 7. Strictly allowlist legacy AnimeSDK endpoints (/search, /content, /stream only)
    // Blocks unauthenticated /download/*, /meta/*, /openapi.json, /proxy exposed by anime-sdk
    if (ALLOWED_LEGACY_SDK_PATHS.has(pathname) && originalListeners.length > 0) {
      originalListeners[0](req, res);
      return;
    }

    sendJson(res, 404, { error: "Not found" }, corsHeaders);
  } catch (err) {
    console.error("[AnimeSDK] Unhandled request error");
    sendJson(res, err?.status || 500, { error: "Internal streaming server error" }, corsHeaders);
  }
});

sdkServer.listen(PORT, BIND_HOST, () => {
  console.log(`[AnimeSDK] Unified server running on http://${BIND_HOST}:${PORT}`);
  console.log(
    `[AnimeSDK] Active engines: Anivexa (14 providers) + Kuhi Race + Miruro Pipe + AnimeSDK (5 providers) + Hardened v2 HMAC Proxy`
  );
});

const shutdown = () => {
  console.log("\n[AnimeSDK] Shutting down gracefully...");
  sdkServer.close(() => {
    console.log("[AnimeSDK] Server stopped.");
    process.exit(0);
  });
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
