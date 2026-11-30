import crypto from "node:crypto";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";

export const MIN_PRODUCTION_SECRET_LENGTH = 32;
export const DEFAULT_SIGNATURE_TTL_SECONDS = 15 * 60; // 15 minutes
export const MAX_SIGNATURE_TTL_SECONDS = 60 * 60; // 1 hour
export const MAX_PROXY_URL_LENGTH = 2048;
export const MAX_HEADER_PARAM_LENGTH = 2048;
export const MAX_PROXY_REDIRECTS = 5;
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 15_000;
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024; // 2 MB
export const MAX_SEGMENT_BUFFER_BYTES = 25 * 1024 * 1024; // 25 MB
export const MAX_STREAM_BYTES = 100 * 1024 * 1024; // 100 MB

const ALLOWED_PROXY_PORTS = new Set(["", "80", "443"]);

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

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
  ".nip.io",
  ".sslip.io",
  ".xip.io",
];

/**
 * Known upstream provider and CDN hostnames (used when strict host allowlist mode is enabled).
 */
export const ALLOWED_PROXY_HOSTS: readonly string[] = [
  "animeparadise.moe",
  "stream.animeparadise.moe",
  "api.animeparadise.moe",
  "allmanga.to",
  "allanime.day",
  "api.allanime.day",
  "anikoto.moe",
  "anikototv.to",
  "anikotoapi.site",
  "gogoanime3.co",
  "megaplay.buzz",
  "megaplay.moe",
  "mp4upload.com",
  "anifast.stream",
  "bunnycdn.ru",
  "anineko.to",
  "anizone.to",
  "seiryuu.vid-cdn.xyz",
  "vid-cdn.xyz",
  "reanime.to",
  "flixcloud.cc",
  "aniwaves.ru",
  "krussdomi.com",
  "kickassanime.mx",
  "kaast1.com",
  "animegg.org",
  "mkissa.to",
  "mkissa.net",
  "animeonsen.xyz",
  "senshi.live",
  "anime-dunya.com",
  "echovideo.ru",
  "upn.one",
  "vidmoly.net",
  "vidcloud.se",
  "miruro.ru",
  "miruro.bz",
  "miruro.online",
];

export const PROXY_SECURITY_HEADERS: Readonly<Record<string, string>> = {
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
  "multipart/x-mixed-replace",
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

export class ProxySecurityError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 403, code = "PROXY_SECURITY_ERROR") {
    super(message);
    this.name = "ProxySecurityError";
    this.status = status;
    this.code = code;
  }
}

declare global {
  var __nayozuEphemeralProxySecret: string | undefined;
}

/**
 * Returns the primary HMAC signing secret.
 * - In production, fails closed (returns null) if ANIMESDK_SIGN_SECRET is unset or < 32 chars.
 * - In development/test, uses ANIMESDK_SIGN_SECRET if set, otherwise generates a cryptographically
 *   random per-process ephemeral key (never a static hardcoded default).
 */
export function getProxySecret(
  env: Record<string, string | undefined> = process.env
): string | null {
  const configured = env.ANIMESDK_SIGN_SECRET?.trim();
  const isProd = env.NODE_ENV === "production";

  if (configured) {
    if (isProd && configured.length < MIN_PRODUCTION_SECRET_LENGTH) {
      return null;
    }
    return configured;
  }

  if (isProd) {
    return null;
  }

  if (!globalThis.__nayozuEphemeralProxySecret) {
    globalThis.__nayozuEphemeralProxySecret = crypto.randomBytes(32).toString("hex");
  }
  return globalThis.__nayozuEphemeralProxySecret;
}

/**
 * Returns valid verification secrets in priority order (primary, then optional previous secret
 * for zero-downtime key rotation via ANIMESDK_SIGN_SECRET_PREVIOUS).
 */
export function getProxyVerificationSecrets(
  env: Record<string, string | undefined> = process.env
): string[] {
  const isProd = env.NODE_ENV === "production";
  const primary = getProxySecret(env);
  if (!primary) return [];

  const secrets = [primary];
  const previous = env.ANIMESDK_SIGN_SECRET_PREVIOUS?.trim();
  if (
    previous &&
    previous !== primary &&
    (!isProd || previous.length >= MIN_PRODUCTION_SECRET_LENGTH)
  ) {
    secrets.push(previous);
  }
  return secrets;
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    // Reject leading zeros (octal ambiguity)
    if (part.length > 1 && part.startsWith("0")) return null;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function isBlockedIpv4Uint32(ipNum: number): boolean {
  const a = (ipNum >>> 24) & 0xff;
  const b = (ipNum >>> 16) & 0xff;
  const c = (ipNum >>> 8) & 0xff;

  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT + Alibaba metadata 100.100.100.200)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local + AWS/GCP/Azure IMDS)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (6to4 relay)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)
  return false;
}

function parseIpv6ToGroups(rawIp: string): number[] | null {
  const withoutZone = rawIp.split("%")[0].toLowerCase();
  if (!withoutZone) return null;

  // Handle embedded IPv4 suffix (e.g., ::ffff:127.0.0.1)
  let working = withoutZone;
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const v4Part = working.slice(lastColon + 1);
    const v4Num = parseIpv4ToUint32(v4Part);
    if (v4Num === null) return null;
    const hi = ((v4Num >>> 16) & 0xffff).toString(16);
    const lo = (v4Num & 0xffff).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split("::");
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];

  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;

  const fullStrGroups =
    halves.length === 2
      ? [...left, ...Array<string>(missing).fill("0"), ...right]
      : left;

  if (fullStrGroups.length !== 8) return null;

  const groups: number[] = [];
  for (const g of fullStrGroups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(Number.parseInt(g, 16));
  }
  return groups;
}

/**
 * Checks whether an IPv4 or IPv6 literal falls into a private, loopback, link-local,
 * multicast, documentation, CGNAT, cloud-metadata, or reserved range.
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!ip) return true;

  const ipVersion = net.isIP(ip.split("%")[0]);
  if (ipVersion === 4) {
    const v4 = parseIpv4ToUint32(ip);
    return v4 === null ? true : isBlockedIpv4Uint32(v4);
  }

  if (ipVersion === 6) {
    const g = parseIpv6ToGroups(ip);
    if (!g) return true;

    const allZero = g.every((x) => x === 0);
    if (allZero) return true; // :: (unspecified)

    const isLoopback =
      g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 &&
      g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1;
    if (isLoopback) return true; // ::1

    // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::/96) or IPv4-translated (::ffff:0:0:0/96)
    const isV4Mapped =
      g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 &&
      g[4] === 0 && (g[5] === 0xffff || g[5] === 0);
    if (isV4Mapped) {
      const embeddedV4 = (((g[6] << 16) | g[7]) >>> 0);
      return isBlockedIpv4Uint32(embeddedV4);
    }

    // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
    if (g[0] === 0x0064 && g[1] === 0xff9b) {
      if (g[2] === 0x0001) return true;
      const embeddedV4 = (((g[6] << 16) | g[7]) >>> 0);
      return isBlockedIpv4Uint32(embeddedV4);
    }

    // 6to4 (2002::/16) embeds IPv4 in g[1..2]
    if (g[0] === 0x2002) {
      const embeddedV4 = (((g[1] << 16) | g[2]) >>> 0);
      if (isBlockedIpv4Uint32(embeddedV4)) return true;
    }

    // Teredo (2001:0000::/32)
    if (g[0] === 0x2001 && g[1] === 0x0000) return true;

    // Discard-only (100::/64)
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;

    // Documentation (2001:db8::/32)
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true;

    // Benchmarking / Orchid (2001:2::/48, 2001:10::/28, 2001:20::/28)
    if (g[0] === 0x2001 && (g[1] === 0x0002 || (g[1] & 0xfff0) === 0x0010 || (g[1] & 0xfff0) === 0x0020)) {
      return true;
    }

    // Unique Local Addresses fc00::/7 (includes fc00:: through fdff:: and AWS IMDSv2 fd00:ec2::254)
    if ((g[0] & 0xfe00) === 0xfc00) return true;

    // Link-local fe80::/10 (fe80:: through febf::)
    if ((g[0] & 0xffc0) === 0xfe80) return true;

    // Site-local deprecated fec0::/10
    if ((g[0] & 0xffc0) === 0xfec0) return true;

    // Multicast ff00::/8
    if ((g[0] & 0xff00) === 0xff00) return true;

    return false;
  }

  return true;
}

/**
 * Checks whether a hostname is a loopback, link-local, metadata, internal, or private/reserved IP address.
 */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");

  if (!normalized) return true;

  if (BLOCKED_HOSTNAMES.has(normalized)) return true;
  if (BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) {
    return true;
  }

  // Reject zone-id or whitespace in hostnames
  if (/[\s%]/.test(normalized)) return true;

  const ipVersion = net.isIP(normalized);
  if (ipVersion !== 0) {
    return isBlockedIpAddress(normalized);
  }

  // Reject raw numeric / hex / octal IPv4 obfuscation (e.g. 2130706433, 0x7f000001, 0177.0.0.1)
  if (/^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(normalized)) {
    return true;
  }
  if (/^(\d+|0x[0-9a-f]+)(\.(\d+|0x[0-9a-f]+)){1,3}$/i.test(normalized)) {
    return true;
  }

  return false;
}

function getEffectiveAllowedHosts(
  env: Record<string, string | undefined> = process.env
): string[] {
  const extra = (env.ANIMESDK_EXTRA_ALLOWED_HOSTS || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return [...ALLOWED_PROXY_HOSTS, ...extra];
}

export interface TargetUrlValidationResult {
  ok: boolean;
  url?: URL;
  reason?: string;
}

/**
 * Validates a proxy target URL for protocol, credentials, port, hostname, IP range,
 * and optional strict domain allowlist.
 */
export function validateProxyTargetUrl(
  rawUrl: string,
  options?: {
    strictHostAllowlist?: boolean;
    env?: Record<string, string | undefined>;
  }
): TargetUrlValidationResult {
  if (!rawUrl || typeof rawUrl !== "string") {
    return { ok: false, reason: "Missing target URL" };
  }

  if (rawUrl.length > MAX_PROXY_URL_LENGTH) {
    return { ok: false, reason: "Target URL exceeds maximum length" };
  }

  if (/[\x00-\x1f\x7f\s\\]/.test(rawUrl)) {
    return { ok: false, reason: "Target URL contains invalid characters" };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Malformed target URL" };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: "Only HTTP and HTTPS protocols are permitted" };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Credentials in URLs are not permitted" };
  }

  if (!ALLOWED_PROXY_PORTS.has(parsed.port)) {
    return { ok: false, reason: "Target port is not permitted" };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) {
    return { ok: false, reason: "Missing target hostname" };
  }

  if (isPrivateOrLoopbackHost(host)) {
    return { ok: false, reason: "Private, loopback, link-local, or internal host is not permitted" };
  }

  const isRawIp = net.isIP(host) !== 0;
  if (!isRawIp && !host.includes(".")) {
    return { ok: false, reason: "Single-label hostnames are not permitted" };
  }

  const env = options?.env ?? process.env;
  const strictMode =
    options?.strictHostAllowlist ?? env.ANIMESDK_STRICT_HOST_ALLOWLIST === "true";

  if (strictMode) {
    if (isRawIp) {
      return { ok: false, reason: "Raw IP hosts are not permitted in strict allowlist mode" };
    }
    const allowedHosts = getEffectiveAllowedHosts(env);
    const matched = allowedHosts.some(
      (allowed) => host === allowed || host.endsWith(`.${allowed}`)
    );
    if (!matched) {
      return { ok: false, reason: "Host is not in the configured allowlist" };
    }
  }

  return { ok: true, url: parsed };
}

/**
 * Backward-compatible boolean helper for target URL host validation.
 */
export function isAllowedProxyHost(
  rawUrl: string,
  options?: { strictHostAllowlist?: boolean }
): boolean {
  return validateProxyTargetUrl(rawUrl, options).ok;
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true }
) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookup: DnsLookupFn = (hostname, options) =>
  dns.lookup(hostname, options);

export interface ResolvedIpRecord {
  address: string;
  family: 4 | 6;
}

/**
 * Resolves DNS for `hostname` and verifies that EVERY returned A/AAAA record is a public,
 * non-blocked IP address. Returns the validated IP records so the caller can pin the
 * outbound socket directly to a validated address (eliminating DNS rebinding TOCTOU).
 */
export async function assertSafeResolvedHostRecords(
  hostname: string,
  lookupFn: DnsLookupFn = defaultDnsLookup
): Promise<ResolvedIpRecord[]> {
  const cleaned = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!cleaned || isPrivateOrLoopbackHost(cleaned)) {
    throw new ProxySecurityError("Target host is not permitted", 403, "BLOCKED_HOST");
  }

  const rawIpVersion = net.isIP(cleaned);
  if (rawIpVersion !== 0) {
    if (isBlockedIpAddress(cleaned)) {
      throw new ProxySecurityError("Target IP is not permitted", 403, "BLOCKED_IP");
    }
    return [{ address: cleaned, family: rawIpVersion === 6 ? 6 : 4 }];
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookupFn(cleaned, { all: true, verbatim: true });
  } catch {
    throw new ProxySecurityError("Unable to resolve upstream host", 502, "DNS_LOOKUP_FAILED");
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new ProxySecurityError("Upstream host resolved to no addresses", 502, "DNS_EMPTY");
  }

  const validated: ResolvedIpRecord[] = [];
  for (const rec of records) {
    if (!rec?.address || isBlockedIpAddress(rec.address)) {
      throw new ProxySecurityError(
        "Upstream host resolved to a restricted network address",
        403,
        "DNS_BLOCKED_IP"
      );
    }
    const family = rec.family === 6 || net.isIP(rec.address) === 6 ? 6 : 4;
    validated.push({ address: rec.address, family });
  }

  return validated;
}

/**
 * Resolves DNS for `hostname` and verifies that EVERY returned A/AAAA record is a public,
 * non-blocked IP address. Prevents DNS-to-internal SSRF attacks before outbound fetch.
 */
export async function assertSafeResolvedHost(
  hostname: string,
  lookupFn: DnsLookupFn = defaultDnsLookup
): Promise<string[]> {
  const records = await assertSafeResolvedHostRecords(hostname, lookupFn);
  return records.map((r) => r.address);
}

/**
 * Computes a canonical v2 HMAC-SHA256 signature binding method, expiration, URL, and encoded headers.
 */
export function computeProxySignature(
  targetUrl: string,
  hParam: string | null | undefined,
  exp: number,
  secret: string,
  method = "GET"
): string {
  const normalizedMethod = method.toUpperCase();
  const normalizedH = hParam ?? "";
  const canonical = `v2\n${normalizedMethod}\n${exp}\n${targetUrl.length}:${targetUrl}\n${normalizedH.length}:${normalizedH}`;
  return crypto.createHmac("sha256", secret).update(canonical).digest("hex");
}

/**
 * Timing-safe string comparison to prevent timing attacks on HMAC signatures.
 */
export function timingSafeEquals(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export interface VerifyProxySignatureResult {
  ok: boolean;
  reason?:
    | "secret_unconfigured"
    | "missing_signature"
    | "invalid_expiry"
    | "expired"
    | "invalid_signature";
}

/**
 * Verifies a v2 HMAC proxy signature, expiration window, HTTP method binding, and supports key rotation.
 */
export function verifyProxySignature(params: {
  targetUrl: string;
  hParam?: string | null;
  expParam?: string | null;
  sig?: string | null;
  method?: string;
  nowSeconds?: number;
  secrets?: string[];
}): VerifyProxySignatureResult {
  const secrets = params.secrets ?? getProxyVerificationSecrets();
  if (secrets.length === 0) {
    return { ok: false, reason: "secret_unconfigured" };
  }

  const { targetUrl, hParam, expParam, sig } = params;
  const method = (params.method || "GET").toUpperCase();
  const canonicalMethod = method === "HEAD" ? "GET" : method;

  if (!sig || !/^[0-9a-f]{64}$/i.test(sig)) {
    return { ok: false, reason: "missing_signature" };
  }

  if (!expParam || !/^\d{10,12}$/.test(expParam)) {
    return { ok: false, reason: "invalid_expiry" };
  }

  const exp = Number.parseInt(expParam, 10);
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);

  if (!Number.isFinite(exp)) {
    return { ok: false, reason: "invalid_expiry" };
  }

  if (exp < now) {
    return { ok: false, reason: "expired" };
  }

  if (exp > now + MAX_SIGNATURE_TTL_SECONDS + 60) {
    return { ok: false, reason: "invalid_expiry" };
  }

  const normalizedSig = sig.toLowerCase();
  for (const secret of secrets) {
    const expected = computeProxySignature(
      targetUrl,
      hParam,
      exp,
      secret,
      canonicalMethod
    );
    if (timingSafeEquals(normalizedSig, expected)) {
      return { ok: true };
    }
  }

  return { ok: false, reason: "invalid_signature" };
}

/**
 * Safely extracts only the hostname from a URL for sanitized logging without secrets or query parameters.
 */
export function getSanitizedHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return "invalid-url";
  }
}

/**
 * Constructs a v2 signed proxy URL with expiration timestamp.
 * Throws ProxySecurityError if secret is unconfigured or target URL fails validation.
 */
export function buildSignedProxyUrl(
  proxyBase: string,
  targetUrl: string,
  hParam?: string | null,
  options?: {
    secret?: string;
    ttlSeconds?: number;
    nowSeconds?: number;
    method?: string;
  }
): string {
  const secret = options?.secret ?? getProxySecret();
  if (!secret) {
    throw new ProxySecurityError(
      "Proxy signing secret is not configured",
      503,
      "SECRET_UNCONFIGURED"
    );
  }

  const validation = validateProxyTargetUrl(targetUrl);
  if (!validation.ok) {
    throw new ProxySecurityError(
      validation.reason || "Target URL is not permitted",
      403,
      "INVALID_TARGET_URL"
    );
  }

  const now = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = Math.min(
    Math.max(Math.floor(options?.ttlSeconds ?? DEFAULT_SIGNATURE_TTL_SECONDS), 30),
    MAX_SIGNATURE_TTL_SECONDS
  );
  const exp = now + ttl;
  const sig = computeProxySignature(
    targetUrl,
    hParam,
    exp,
    secret,
    options?.method || "GET"
  );

  const parts = [`url=${encodeURIComponent(targetUrl)}`];
  if (hParam) parts.push(`h=${encodeURIComponent(hParam)}`);
  parts.push(`exp=${exp}`);
  parts.push(`sig=${sig}`);
  return `${proxyBase}?${parts.join("&")}`;
}

export interface ParsedUpstreamHeaders {
  headers: Record<string, string>;
  flixKey: string | null;
}

function isSafeHeaderValue(value: string, maxLen: number): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLen) {
    return false;
  }
  return !/[\r\n\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);
}

/**
 * Parses and strictly allowlists upstream playback headers from the encoded `h` parameter.
 * Blocks arbitrary header injection (Host, Cookie, Authorization, X-Forwarded-For, etc.).
 */
export function parseAllowedUpstreamHeaders(
  hParam: string | null | undefined
): ParsedUpstreamHeaders {
  const headers: Record<string, string> = {};
  let flixKey: string | null = null;

  if (!hParam || typeof hParam !== "string") {
    return { headers, flixKey };
  }
  if (hParam.length > MAX_HEADER_PARAM_LENGTH) {
    throw new ProxySecurityError("Header payload exceeds maximum size", 400, "HEADER_TOO_LARGE");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(hParam, "base64").toString("utf8"));
  } catch {
    return { headers, flixKey };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { headers, flixKey };
  }

  for (const [rawKey, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof rawVal !== "string") continue;
    const keyLower = rawKey.toLowerCase();

    if (rawKey === "__flixKey") {
      if (isSafeHeaderValue(rawVal, 256) && /^[A-Za-z0-9+/=_-]+$/.test(rawVal)) {
        flixKey = rawVal;
      }
      continue;
    }

    if (keyLower === "referer") {
      if (!isSafeHeaderValue(rawVal, 512)) continue;
      const check = validateProxyTargetUrl(rawVal);
      if (check.ok) {
        headers["Referer"] = rawVal;
      }
      continue;
    }

    if (keyLower === "origin") {
      if (!isSafeHeaderValue(rawVal, 256)) continue;
      try {
        const u = new URL(rawVal);
        if ((u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password) {
          const check = validateProxyTargetUrl(u.origin);
          if (check.ok) {
            headers["Origin"] = u.origin;
          }
        }
      } catch {
        // Ignore malformed Origin
      }
      continue;
    }

    if (keyLower === "user-agent") {
      if (isSafeHeaderValue(rawVal, 256)) {
        headers["User-Agent"] = rawVal;
      }
      continue;
    }

    if (keyLower === "accept-language") {
      if (isSafeHeaderValue(rawVal, 64)) {
        headers["Accept-Language"] = rawVal;
      }
      continue;
    }
    // All other headers (Host, Cookie, Authorization, X-Forwarded-For, etc.) are intentionally dropped.
  }

  return { headers, flixKey };
}

/**
 * Performs an HTTP/HTTPS request pinned directly to a pre-validated IP address.
 * Uses a custom socket `lookup` callback so Node never performs a second DNS lookup
 * (eliminating DNS rebinding TOCTOU) while preserving the original Host header and TLS SNI.
 */
export function pinnedHttpFetch(
  parsedUrl: URL,
  pinned: ResolvedIpRecord,
  options: {
    method?: "GET" | "HEAD";
    headers: Record<string, string>;
    signal?: AbortSignal;
  }
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const isHttps = parsedUrl.protocol === "https:";
    const transport = isHttps ? https : http;
    const method = options.method ?? "GET";
    const port = parsedUrl.port
      ? Number.parseInt(parsedUrl.port, 10)
      : isHttps
        ? 443
        : 80;

    const reqHeaders: Record<string, string> = {
      ...options.headers,
      Host: parsedUrl.host,
    };

    const pinnedLookup = (
      _hostname: string,
      lookupOpts: unknown,
      callback?: (...args: unknown[]) => void
    ) => {
      const cb = typeof lookupOpts === "function" ? (lookupOpts as (...args: unknown[]) => void) : callback;
      const opts = typeof lookupOpts === "object" && lookupOpts !== null ? (lookupOpts as { all?: boolean }) : {};
      if (!cb) return;
      if (opts.all) {
        cb(null, [{ address: pinned.address, family: pinned.family }]);
      } else {
        cb(null, pinned.address, pinned.family);
      }
    };

    const req = transport.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method,
        headers: reqHeaders,
        lookup: pinnedLookup as unknown as typeof import("node:dns").lookup,
        ...(isHttps ? { servername: parsedUrl.hostname } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 502;
        const webHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) webHeaders.append(k, item);
          } else {
            webHeaders.set(k, v);
          }
        }

        const isNullBodyStatus =
          method === "HEAD" ||
          status === 204 ||
          status === 205 ||
          status === 304 ||
          (status >= 300 && status < 400);

        if (isNullBodyStatus) {
          res.resume();
          resolve(new Response(null, { status, headers: webHeaders }));
          return;
        }

        const bodyStream = Readable.toWeb(res) as ReadableStream<Uint8Array>;
        resolve(new Response(bodyStream, { status, headers: webHeaders }));
      }
    );

    const onAbort = () => {
      const abortErr = new Error("Upstream request aborted");
      abortErr.name =
        options.signal?.reason instanceof Error && options.signal.reason.name === "TimeoutError"
          ? "TimeoutError"
          : "AbortError";
      req.destroy(abortErr);
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
      req.once("close", () => {
        options.signal?.removeEventListener("abort", onAbort);
      });
    }

    req.once("error", (err) => {
      reject(err);
    });

    req.end();
  });
}

/**
 * Fetches an upstream URL while manually validating every redirect destination (protocol, host,
 * port, credentials, and resolved DNS IPs) and pinning each outbound socket to the validated IP.
 */
export async function fetchWithSafeRedirects(
  initialUrl: string,
  options: {
    method?: "GET" | "HEAD";
    headers: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxRedirects?: number;
    lookupFn?: DnsLookupFn;
    fetchFn?: typeof fetch;
    strictHostAllowlist?: boolean;
  }
): Promise<{ response: Response; finalUrl: string }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? MAX_PROXY_REDIRECTS;
  const lookupFn = options.lookupFn ?? defaultDnsLookup;
  const method = options.method ?? "GET";

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  let currentUrl = initialUrl;
  let currentHeaders = { ...options.headers };

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const check = validateProxyTargetUrl(currentUrl, {
      strictHostAllowlist: options.strictHostAllowlist,
    });
    if (!check.ok || !check.url) {
      throw new ProxySecurityError(
        check.reason || "Target URL is not permitted",
        403,
        hop === 0 ? "INVALID_TARGET_URL" : "BLOCKED_REDIRECT_TARGET"
      );
    }

    const resolvedRecords = await assertSafeResolvedHostRecords(check.url.hostname, lookupFn);
    const pinnedRecord = resolvedRecords[0];

    let res: Response;
    try {
      if (options.fetchFn) {
        res = await options.fetchFn(check.url.toString(), {
          method,
          headers: currentHeaders,
          redirect: "manual",
          signal: combinedSignal,
        });
      } else {
        res = await pinnedHttpFetch(check.url, pinnedRecord, {
          method,
          headers: currentHeaders,
          signal: combinedSignal,
        });
      }
    } catch (err) {
      if (err instanceof ProxySecurityError) throw err;
      const isTimeout =
        err instanceof Error &&
        (err.name === "TimeoutError" || err.name === "AbortError");
      throw new ProxySecurityError(
        isTimeout ? "Upstream request timed out" : "Upstream fetch failed",
        isTimeout ? 504 : 502,
        isTimeout ? "UPSTREAM_TIMEOUT" : "UPSTREAM_FETCH_FAILED"
      );
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      // Release body stream on redirect responses
      await res.body?.cancel().catch(() => {});

      if (!location) {
        throw new ProxySecurityError("Upstream redirect missing Location header", 502, "INVALID_REDIRECT");
      }
      if (hop === maxRedirects) {
        throw new ProxySecurityError("Too many upstream redirects", 502, "TOO_MANY_REDIRECTS");
      }

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, check.url);
      } catch {
        throw new ProxySecurityError("Malformed redirect URL", 502, "INVALID_REDIRECT");
      }

      // Drop custom Origin when crossing origins on redirect
      if (nextUrl.origin !== check.url.origin && currentHeaders["Origin"]) {
        const nextHeaders = { ...currentHeaders };
        delete nextHeaders["Origin"];
        currentHeaders = nextHeaders;
      }

      currentUrl = nextUrl.toString();
      continue;
    }

    return { response: res, finalUrl: check.url.toString() };
  }

  throw new ProxySecurityError("Too many upstream redirects", 502, "TOO_MANY_REDIRECTS");
}

/**
 * Checks whether an upstream Content-Type is active web content that must never be served by the proxy.
 */
export function isBlockedContentType(contentType: string): boolean {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() || "";
  if (!mime) return false;
  return BLOCKED_CONTENT_TYPES.some((blocked) => mime === blocked || mime.includes(blocked));
}

/**
 * Determines a safe Content-Type for non-HLS proxied media/subtitles, or returns null if unsafe.
 */
export function resolveSafeMediaContentType(
  upstreamContentType: string,
  cleanUrl: string
): string | null {
  const mime = upstreamContentType.split(";")[0]?.trim().toLowerCase() || "";

  if (isBlockedContentType(mime)) {
    return null;
  }

  if (cleanUrl.endsWith(".vtt") || cleanUrl.includes("/captions") || cleanUrl.includes("captions?")) {
    if (!mime || mime === "text/vtt" || mime === "text/plain" || mime === "application/octet-stream") {
      return "text/vtt; charset=utf-8";
    }
    return null;
  }

  if (cleanUrl.endsWith(".srt") || cleanUrl.endsWith(".ass") || cleanUrl.endsWith(".ssa")) {
    if (
      !mime ||
      mime === "text/plain" ||
      mime === "text/srt" ||
      mime === "application/x-subrip" ||
      mime === "application/octet-stream" ||
      SAFE_PASSTHROUGH_CONTENT_TYPES.has(mime)
    ) {
      return "text/plain; charset=utf-8";
    }
    return null;
  }

  if (cleanUrl.endsWith(".ts") || cleanUrl.includes("/ts")) {
    if (!mime || mime.startsWith("video/") || mime === "application/octet-stream" || mime === "binary/octet-stream" || mime.startsWith("image/")) {
      return "video/mp2t";
    }
    return null;
  }

  if (cleanUrl.endsWith(".mp4") || cleanUrl.endsWith(".m4s")) {
    if (!mime || mime.startsWith("video/") || mime.startsWith("audio/") || mime === "application/mp4" || mime === "application/octet-stream") {
      return "video/mp4";
    }
    return null;
  }

  if (cleanUrl.endsWith(".key") || cleanUrl.includes("/key")) {
    if (!mime || mime === "application/octet-stream" || mime === "binary/octet-stream" || mime === "text/plain") {
      return "application/octet-stream";
    }
    return null;
  }

  if (SAFE_PASSTHROUGH_CONTENT_TYPES.has(mime)) {
    return mime;
  }

  if (mime.startsWith("video/") || mime.startsWith("audio/")) {
    return mime;
  }

  // Some HLS CDNs disguise MPEG-TS segments with generic octet-stream or image/* MIME types
  if (!mime || mime === "image/png" || mime === "image/jpeg" || mime === "image/webp" || mime === "image/gif") {
    return "application/octet-stream";
  }

  return null;
}

/**
 * Reads a Web ReadableStream into a Buffer while enforcing a strict maximum byte limit.
 */
export async function readBodyWithLimit(
  response: Response,
  maxBytes: number
): Promise<Buffer> {
  const clHeader = response.headers.get("content-length");
  if (clHeader) {
    const declared = Number.parseInt(clHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new ProxySecurityError("Upstream response exceeds size limit", 413, "RESPONSE_TOO_LARGE");
    }
  }

  if (!response.body) {
    return Buffer.alloc(0);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ProxySecurityError("Upstream response exceeds size limit", 413, "RESPONSE_TOO_LARGE");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
}

/**
 * Wraps a ReadableStream to enforce a maximum streamed byte count.
 */
export function createByteLimitedStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number
): ReadableStream<Uint8Array> {
  let transferred = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        transferred += chunk.byteLength;
        if (transferred > maxBytes) {
          controller.error(
            new ProxySecurityError("Upstream stream exceeds size limit", 413, "RESPONSE_TOO_LARGE")
          );
          return;
        }
        controller.enqueue(chunk);
      },
    })
  );
}

/**
 * Rewrites all variant playlists, iframe playlists, encryption keys, and chunk URLs
 * in an M3U8 manifest through the proxy with valid v2 expiring HMAC signatures.
 * Rejects any child URI that fails SSRF/URL validation rather than signing it.
 */
export function rewriteHlsManifest(
  manifest: string,
  baseUrl: string,
  proxyBase: string,
  hParam?: string | null,
  options?: { secret?: string; ttlSeconds?: number; nowSeconds?: number }
): string {
  const wrap = (uri: string) => {
    let abs: string;
    try {
      abs = new URL(uri, baseUrl).href;
    } catch {
      return "# blocked-invalid-uri";
    }
    const check = validateProxyTargetUrl(abs);
    if (!check.ok) {
      return "# blocked-unsafe-uri";
    }
    return buildSignedProxyUrl(proxyBase, abs, hParam, options);
  };

  return manifest
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return trimmed.replace(
          /URI=(["'])(.*?)\1/g,
          (_, quote, uri) => `URI=${quote}${wrap(uri)}${quote}`
        );
      }
      return wrap(trimmed);
    })
    .join("\n");
}

/**
 * Decrypts a FlixCloud Base64+XOR encrypted HLS manifest if it does not already start with #EXTM3U.
 */
export function decryptFlixCloudManifest(
  rawTextOrBuffer: string | Buffer,
  playlistKey?: string | null
): string {
  const text =
    typeof rawTextOrBuffer === "string"
      ? rawTextOrBuffer.trim()
      : rawTextOrBuffer.toString("utf8").trim();

  if (text.startsWith("#EXTM3U") || !playlistKey) {
    return text;
  }

  try {
    const key = Buffer.from(playlistKey, "base64");
    if (!key.length) return text;
    const payload = Buffer.from(text, "base64");
    const out = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) {
      out[i] = payload[i] ^ key[i % key.length];
    }
    const decoded = out.toString("utf8").trim();
    if (decoded.startsWith("#EXTM3U")) {
      return decoded;
    }
  } catch {
    // Fallback to raw text
  }
  return text;
}

const FLIX_IMAGE_SEGMENT_XOR_KEY = Uint8Array.from([
  157, 42, 241, 71, 179, 142, 92, 112, 166, 25, 228, 59, 216, 98, 15, 197,
]);

/**
 * Unwraps FlixCloud HD-2 PNG/WebP-disguised MPEG-TS segments.
 */
export function unwrapFlixImageSegment(bodyBuffer: Buffer): {
  body: Buffer;
  unwrapped: boolean;
} {
  let offset = 0;
  let needsXor = false;

  const isWebp =
    bodyBuffer.length > 12 &&
    bodyBuffer[0] === 0x52 &&
    bodyBuffer[1] === 0x49 &&
    bodyBuffer[2] === 0x46 &&
    bodyBuffer[3] === 0x46 &&
    bodyBuffer[8] === 0x57 &&
    bodyBuffer[9] === 0x45 &&
    bodyBuffer[10] === 0x42 &&
    bodyBuffer[11] === 0x50;

  const isPng =
    bodyBuffer.length > 8 &&
    bodyBuffer[0] === 0x89 &&
    bodyBuffer[1] === 0x50 &&
    bodyBuffer[2] === 0x4e &&
    bodyBuffer[3] === 0x47 &&
    bodyBuffer[4] === 0x0d &&
    bodyBuffer[5] === 0x0a &&
    bodyBuffer[6] === 0x1a &&
    bodyBuffer[7] === 0x0a;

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

export interface MinimalStreamData {
  type: "video";
  streams: Array<{
    sourceUrl: string;
    isHLS?: boolean;
    quality?: string;
    language?: string;
    headers?: Record<string, string>;
    playlistKey?: string | null;
    subtitles?: Array<{
      url: string;
      label: string;
      language: string;
      format?: string;
      default?: boolean;
    }>;
  }>;
}

/**
 * Normalizes and validates all stream source URLs and subtitle URLs to route through the
 * same-origin Next.js proxy route with valid expiring v2 HMAC signatures.
 * Any unsafe/private/malformed provider URLs are dropped rather than signed.
 */
export function rewriteStreamToSameOriginProxy<T extends MinimalStreamData>(
  stream: T,
  proxyBase = "/api/anime-sdk/proxy",
  options?: { secret?: string; ttlSeconds?: number; nowSeconds?: number }
): T {
  const safeStreams: T["streams"] = [];

  for (const s of stream.streams) {
    let targetUrl = s.sourceUrl;
    let hParam: string | null = null;

    try {
      if (s.sourceUrl.includes("/proxy?")) {
        const parsed = new URL(s.sourceUrl, "http://localhost");
        targetUrl = parsed.searchParams.get("url") || targetUrl;
        hParam = parsed.searchParams.get("h");
      } else {
        const payloadObj: Record<string, string> = {};
        if (s.headers && typeof s.headers === "object") {
          for (const [k, v] of Object.entries(s.headers)) {
            if (typeof v === "string") payloadObj[k] = v;
          }
        }
        if (s.playlistKey) {
          payloadObj.__flixKey = s.playlistKey;
        }
        if (Object.keys(payloadObj).length > 0) {
          // Filter through allowlist before encoding
          const rawEncoded = Buffer.from(JSON.stringify(payloadObj)).toString("base64");
          const sanitized = parseAllowedUpstreamHeaders(rawEncoded);
          const cleanObj: Record<string, string> = { ...sanitized.headers };
          if (sanitized.flixKey) cleanObj.__flixKey = sanitized.flixKey;
          if (Object.keys(cleanObj).length > 0) {
            hParam = Buffer.from(JSON.stringify(cleanObj)).toString("base64");
          }
        }
      }
    } catch {
      continue;
    }

    if (!validateProxyTargetUrl(targetUrl).ok) {
      continue;
    }

    const sourceUrl = buildSignedProxyUrl(proxyBase, targetUrl, hParam, options);

    const safeSubtitles = s.subtitles
      ?.map((sub) => {
        let subTarget = sub.url;
        let subH: string | null = hParam;
        try {
          if (sub.url.includes("/proxy?")) {
            const parsed = new URL(sub.url, "http://localhost");
            subTarget = parsed.searchParams.get("url") || subTarget;
            subH = parsed.searchParams.get("h") || hParam;
          }
        } catch {
          return null;
        }

        if (!validateProxyTargetUrl(subTarget).ok) {
          return null;
        }

        return {
          ...sub,
          url: buildSignedProxyUrl(proxyBase, subTarget, subH, options),
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    // Strip raw upstream headers/playlistKey from the client-facing stream object
    // (they are carried in the signed hParam only).
    safeStreams.push({
      ...s,
      sourceUrl,
      headers: undefined,
      playlistKey: undefined,
      ...(safeSubtitles ? { subtitles: safeSubtitles } : {}),
    });
  }

  return {
    ...stream,
    streams: safeStreams,
  };
}

/**
 * Computes restricted CORS headers (never wildcard `*`).
 * Reflects Origin only if same-origin or explicitly configured via NEXT_PUBLIC_SITE_URL
 * (or localhost in non-production).
 */
export function buildSafeCorsHeaders(
  requestOrigin: string | null,
  requestUrl: string,
  env: Record<string, string | undefined> = process.env
): Record<string, string> {
  const base: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Range, Accept",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type",
    Vary: "Origin",
  };

  if (!requestOrigin) {
    return base;
  }

  const allowedOrigins = new Set<string>();
  try {
    allowedOrigins.add(new URL(requestUrl).origin);
  } catch {
    // ignore
  }

  if (env.NEXT_PUBLIC_SITE_URL) {
    try {
      allowedOrigins.add(new URL(env.NEXT_PUBLIC_SITE_URL).origin);
    } catch {
      // ignore
    }
  }

  if (env.NODE_ENV !== "production") {
    allowedOrigins.add("http://localhost:3000");
    allowedOrigins.add("http://127.0.0.1:3000");
  }

  if (allowedOrigins.has(requestOrigin)) {
    base["Access-Control-Allow-Origin"] = requestOrigin;
  }

  return base;
}

// ---------------------------------------------------------------------------
// Lightweight bounded in-memory sliding-window rate limiter for playback APIs
// ---------------------------------------------------------------------------

interface RateLimitEntry {
  timestamps: number[];
  windowMs: number;
  lastSeenMs: number;
}

const MAX_RATE_LIMIT_KEYS = 5000;
const rateLimitStore = new Map<string, RateLimitEntry>();

function evictRateLimitStoreIfNeeded(nowMs: number): void {
  if (rateLimitStore.size < MAX_RATE_LIMIT_KEYS) return;
  for (const [k, entry] of rateLimitStore.entries()) {
    const cutoff = nowMs - entry.windowMs;
    if (
      entry.timestamps.length === 0 ||
      entry.timestamps[entry.timestamps.length - 1] <= cutoff
    ) {
      rateLimitStore.delete(k);
    }
    if (rateLimitStore.size < MAX_RATE_LIMIT_KEYS) return;
  }
  let oldestKey: string | undefined;
  let oldestSeen = Infinity;
  for (const [k, entry] of rateLimitStore.entries()) {
    if (entry.lastSeenMs < oldestSeen) {
      oldestSeen = entry.lastSeenMs;
      oldestKey = k;
    }
  }
  if (oldestKey !== undefined) rateLimitStore.delete(oldestKey);
}

export function checkSlidingWindowRateLimit(
  key: string,
  limit: number,
  windowMs: number,
  nowMs = Date.now()
): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
  const cutoff = nowMs - windowMs;
  let entry = rateLimitStore.get(key);

  if (!entry) {
    evictRateLimitStoreIfNeeded(nowMs);
    entry = { timestamps: [], windowMs, lastSeenMs: nowMs };
    rateLimitStore.set(key, entry);
  } else {
    entry.windowMs = windowMs;
    entry.lastSeenMs = nowMs;
  }

  // Prune expired timestamps
  entry.timestamps = entry.timestamps.filter((t) => t > cutoff);

  if (entry.timestamps.length >= limit) {
    const oldest = entry.timestamps[0] ?? nowMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }

  entry.timestamps.push(nowMs);
  return {
    allowed: true,
    remaining: Math.max(0, limit - entry.timestamps.length),
    retryAfterSeconds: 0,
  };
}

export function resetRateLimitStoreForTests(): void {
  rateLimitStore.clear();
}

function normalizeValidatedIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let trimmed = raw.trim().replace(/^\[|\]$/g, "");
  if (!trimmed || trimmed.length > 64) return null;
  if (trimmed.toLowerCase().startsWith("::ffff:")) {
    const v4Candidate = trimmed.slice(7);
    if (net.isIPv4(v4Candidate)) trimmed = v4Candidate;
  }
  return net.isIP(trimmed) !== 0 ? trimmed.toLowerCase() : null;
}

function resolveProxyProviderForClientId(
  env: Record<string, string | undefined>
): "auto" | "cloudflare" | "vercel" | "fly" | "nginx" | "xff" | "none" {
  const raw = (env.TRUSTED_PROXY_PROVIDER || "").trim().toLowerCase();
  if (
    raw === "auto" ||
    raw === "cloudflare" ||
    raw === "vercel" ||
    raw === "fly" ||
    raw === "nginx" ||
    raw === "xff" ||
    raw === "none"
  ) {
    return raw;
  }
  if ((env.TRUST_PROXY_HOPS || "").trim() === "0") return "none";
  if (env.VERCEL === "1" || env.VERCEL === "true") return "vercel";
  if ((env.FLY_APP_NAME || "").trim().length > 0) return "fly";
  if ((env.CF_PAGES || "").trim().length > 0) return "cloudflare";
  return "auto";
}

function extractRightmostIp(raw: string | null): string | null {
  if (!raw) return null;
  const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
  const chosen = parts.length > 0 ? parts[parts.length - 1] : raw;
  return normalizeValidatedIp(chosen);
}

function extractTrustedXffIp(
  rawXff: string | null,
  env: Record<string, string | undefined>
): string | null {
  if (!rawXff) return null;
  const rawHops = (env.TRUST_PROXY_HOPS || "").trim();
  if (rawHops === "0") return null;
  const validIps = rawXff
    .split(",")
    .map((part) => normalizeValidatedIp(part))
    .filter((ip): ip is string => Boolean(ip));
  if (validIps.length === 0) return null;
  const parsedHops = Number.parseInt(rawHops || "1", 10);
  const trustedHops =
    Number.isInteger(parsedHops) && parsedHops >= 1 && parsedHops <= 10
      ? parsedHops
      : 1;
  const idx = Math.max(0, validIps.length - trustedHops);
  return validIps[idx] ?? null;
}

/**
 * Extracts a spoofing-resistant client IP identifier for rate limiting.
 * Honors explicit/auto-detected `TRUSTED_PROXY_PROVIDER` (preventing cross-provider
 * header spoofing such as forged `CF-Connecting-IP` on Vercel) and `TRUST_PROXY_HOPS`.
 */
export function getClientIdentifier(
  headers: Headers,
  env: Record<string, string | undefined> = process.env
): string {
  const provider = resolveProxyProviderForClientId(env);
  if (provider === "none") return "local";
  if (provider === "cloudflare") {
    return normalizeValidatedIp(headers.get("cf-connecting-ip")) ?? "local";
  }
  if (provider === "vercel") {
    return (
      extractRightmostIp(headers.get("x-vercel-forwarded-for")) ??
      normalizeValidatedIp(headers.get("x-real-ip")) ??
      "local"
    );
  }
  if (provider === "fly") {
    return normalizeValidatedIp(headers.get("fly-client-ip")) ?? "local";
  }
  if (provider === "nginx") {
    return (
      normalizeValidatedIp(headers.get("x-real-ip")) ??
      extractTrustedXffIp(headers.get("x-forwarded-for"), env) ??
      "local"
    );
  }
  if (provider === "xff") {
    return extractTrustedXffIp(headers.get("x-forwarded-for"), env) ?? "local";
  }

  for (const headerName of [
    "cf-connecting-ip",
    "x-vercel-forwarded-for",
    "fly-client-ip",
    "x-real-ip",
  ]) {
    const valid = extractRightmostIp(headers.get(headerName));
    if (valid) return valid;
  }

  return extractTrustedXffIp(headers.get("x-forwarded-for"), env) ?? "local";
}
