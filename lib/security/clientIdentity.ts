import crypto from "node:crypto";
import net from "node:net";

/**
 * Canonical client IP extraction and privacy-preserving subject hashing for Nayozu.
 *
 * Security model for proxy trust (`TRUSTED_PROXY_PROVIDER` & `TRUST_PROXY_HOPS`):
 * - NEVER trust arbitrary client-supplied headers from a different edge provider than
 *   the one actually fronting the deployment (e.g., on Vercel, `CF-Connecting-IP` is NOT
 *   stripped by Vercel and can be forged by any attacker unless ignored!).
 * - Supported `TRUSTED_PROXY_PROVIDER` values:
 *     - "cloudflare" : trusts ONLY single-IP `cf-connecting-ip`
 *     - "vercel"     : trusts ONLY `x-vercel-forwarded-for` (rightmost edge-appended IP),
 *                      falling back to single-IP `x-real-ip`
 *     - "fly"        : trusts ONLY single-IP `fly-client-ip`
 *     - "nginx"      : trusts single-IP `x-real-ip`, else `x-forwarded-for` at index `N - TRUST_PROXY_HOPS`
 *     - "xff"        : trusts ONLY `x-forwarded-for` at index `N - TRUST_PROXY_HOPS`
 *     - "none"       : trusts NO forwarded headers (always returns "local")
 *     - "auto"       : auto-detects Vercel (`VERCEL=1`), Fly (`FLY_APP_NAME`), or Cloudflare Pages (`CF_PAGES`);
 *                      returns "none" if `TRUST_PROXY_HOPS=0`; selects "xff" if `TRUST_PROXY_HOPS` is explicitly
 *                      set (`1..10`); in production with no detected platform or hop count, fails safe to "none"
 *                      instead of trusting arbitrary spoofable platform headers.
 */

export type TrustedProxyProvider =
  | "auto"
  | "cloudflare"
  | "vercel"
  | "fly"
  | "nginx"
  | "xff"
  | "none";

const VALID_PROVIDERS = new Set<TrustedProxyProvider>([
  "auto",
  "cloudflare",
  "vercel",
  "fly",
  "nginx",
  "xff",
  "none",
]);

export const MIN_RATE_LIMIT_HASH_SECRET_LENGTH = 32;

let warnedUnknownProxyProvider = false;
let warnedUnconfiguredProdProxy = false;
let warnedWeakHashSecret = false;

function parseStrictIpv4ToOctets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function parseIpv6ToGroups(rawIp: string): number[] | null {
  // Reject IPv6 zone identifiers (%eth0) so attackers cannot vary zone suffixes
  if (rawIp.includes("%")) return null;
  let working = rawIp.toLowerCase();

  // Handle embedded IPv4 suffix (e.g., ::ffff:203.0.113.50 or 0:0:0:0:0:ffff:203.0.113.50)
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const v4Octets = parseStrictIpv4ToOctets(working.slice(lastColon + 1));
    if (!v4Octets) return null;
    const hi = ((v4Octets[0] << 8) | v4Octets[1]).toString(16);
    const lo = ((v4Octets[2] << 8) | v4Octets[3]).toString(16);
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
 * Formats 8 16-bit IPv6 groups into canonical RFC 5952 compressed lowercase form,
 * collapsing IPv4-mapped IPv6 addresses (`::ffff:0:0/96`) to canonical dotted IPv4.
 */
function formatCanonicalIpv6(groups: number[]): string {
  // Collapse IPv4-mapped IPv6 (0:0:0:0:0:ffff:xxxx:yyyy) to canonical IPv4
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const a = (groups[6] >>> 8) & 0xff;
    const b = groups[6] & 0xff;
    const c = (groups[7] >>> 8) & 0xff;
    const d = groups[7] & 0xff;
    return `${a}.${b}.${c}.${d}`;
  }

  // Find the leftmost longest run of >= 2 consecutive zero groups (RFC 5952)
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) {
        curStart = i;
        curLen = 1;
      } else {
        curLen += 1;
      }
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  const hex = groups.map((g) => g.toString(16));
  if (bestLen < 2) {
    return hex.join(":");
  }
  const left = hex.slice(0, bestStart).join(":");
  const right = hex.slice(bestStart + bestLen).join(":");
  return `${left}::${right}`;
}

/**
 * Validates and canonicalizes an IPv4 or IPv6 literal:
 * - Strips optional `[ipv6]:port`, `[ipv6]`, or `ipv4:port` wrappers safely.
 * - Rejects whitespace, control chars, commas, and IPv6 zone IDs.
 * - Canonicalizes all IPv4-mapped IPv6 forms (`::ffff:203.0.113.50`, `::ffff:cb00:7132`,
 *   `0:0:0:0:0:ffff:203.0.113.50`) to canonical IPv4 (`203.0.113.50`).
 * - Canonicalizes all IPv6 forms to RFC 5952 compressed lowercase (`2001:db8::1`).
 */
export function normalizeValidatedIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let candidate = raw.trim();
  if (!candidate || candidate.length > 64) return null;
  if (/[\s,\x00-\x1f\x7f]/.test(candidate)) return null;

  // Handle bracketed IPv6 with optional port: [2001:db8::1] or [2001:db8::1]:443
  if (candidate.startsWith("[")) {
    const closeIdx = candidate.indexOf("]");
    if (closeIdx === -1) return null;
    const inner = candidate.slice(1, closeIdx);
    const rest = candidate.slice(closeIdx + 1);
    if (rest) {
      if (!/^:\d{1,5}$/.test(rest)) return null;
      const port = Number.parseInt(rest.slice(1), 10);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    }
    candidate = inner;
  } else {
    // Handle IPv4 with optional port: 203.0.113.50:54321
    const firstColon = candidate.indexOf(":");
    const lastColon = candidate.lastIndexOf(":");
    if (firstColon !== -1 && firstColon === lastColon) {
      const hostPart = candidate.slice(0, firstColon);
      const portPart = candidate.slice(firstColon + 1);
      if (/^\d{1,5}$/.test(portPart) && net.isIPv4(hostPart)) {
        const port = Number.parseInt(portPart, 10);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
        candidate = hostPart;
      } else {
        return null;
      }
    }
  }

  const version = net.isIP(candidate);
  if (version === 4) {
    const octets = parseStrictIpv4ToOctets(candidate);
    return octets ? octets.join(".") : null;
  }
  if (version === 6) {
    const groups = parseIpv6ToGroups(candidate);
    return groups ? formatCanonicalIpv6(groups) : null;
  }
  return null;
}

function parseExplicitProxyHops(rawHops: string): number | null {
  if (!/^\d{1,2}$/.test(rawHops)) return null;
  const parsed = Number.parseInt(rawHops, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 10) return null;
  return parsed;
}

export function resolveTrustedProxyProvider(
  env: Record<string, string | undefined> = process.env
): TrustedProxyProvider {
  const raw = (env.TRUSTED_PROXY_PROVIDER || "").trim().toLowerCase();
  if (raw) {
    if (!VALID_PROVIDERS.has(raw as TrustedProxyProvider)) {
      if (env === process.env && !warnedUnknownProxyProvider) {
        warnedUnknownProxyProvider = true;
        console.warn(
          "[RateLimit] Unrecognized TRUSTED_PROXY_PROVIDER value; failing safe to 'none'."
        );
      }
      return "none";
    }
    if (raw !== "auto") {
      return raw as TrustedProxyProvider;
    }
  }

  // Explicit TRUST_PROXY_HOPS=0 disables all proxy header trust
  const rawHops = (env.TRUST_PROXY_HOPS || "").trim();
  if (rawHops === "0") {
    return "none";
  }

  // Auto-detect well-known hosting platforms so spoofed headers from OTHER platforms
  // (e.g., forged CF-Connecting-IP on Vercel) are strictly ignored.
  if (env.VERCEL === "1" || env.VERCEL === "true") {
    return "vercel";
  }
  if ((env.FLY_APP_NAME || "").trim().length > 0) {
    return "fly";
  }
  if ((env.CF_PAGES || "").trim().length > 0) {
    return "cloudflare";
  }

  // If operator explicitly configured TRUST_PROXY_HOPS (1..10) without a platform provider,
  // parse X-Forwarded-For strictly at that hop depth and ignore forged CF/Vercel/Fly headers.
  if (rawHops) {
    const hops = parseExplicitProxyHops(rawHops);
    return hops !== null && hops >= 1 ? "xff" : "none";
  }

  // In production with no detected hosting platform and no explicit proxy configuration,
  // fail safe to "none" rather than trusting arbitrary client-forged platform headers.
  if (env.NODE_ENV === "production") {
    if (env === process.env && !warnedUnconfiguredProdProxy) {
      warnedUnconfiguredProdProxy = true;
      console.warn(
        "[RateLimit] TRUSTED_PROXY_PROVIDER is unset/'auto' on an unrecognized production host; failing safe to 'none'. Set TRUSTED_PROXY_PROVIDER explicitly."
      );
    }
    return "none";
  }

  return "auto";
}

function extractRightmostHeaderIp(raw: string | null): string | null {
  if (!raw) return null;
  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  return normalizeValidatedIp(parts[parts.length - 1]);
}

/**
 * Extracts the client IP from `X-Forwarded-For` for a chain of `H = TRUST_PROXY_HOPS`
 * trusted reverse proxies appending right-to-left:
 *
 *   X-Forwarded-For: [clientSpoofed...], <realClientIp>, <proxy1Ip>, ..., <proxy_{H-1}Ip>
 *                                         ^ index = N - H
 *
 * Security invariants:
 * 1. Indexes on the RAW comma-separated hop list before validation so a malformed
 *    hop token can never shift selection leftward into attacker-supplied entries.
 * 2. Requires `rawParts.length >= H`. If fewer than `H` hops exist (e.g. a direct
 *    request bypassing a proxy), returns `null` (falling back to `"local"`) rather
 *    than accepting an attacker-supplied leftmost IP.
 */
function extractXffTrustedHopIp(
  rawXff: string | null,
  env: Record<string, string | undefined>
): string | null {
  if (!rawXff) return null;
  const rawHops = (env.TRUST_PROXY_HOPS || "").trim();
  let trustedHops = 1;
  if (rawHops !== "") {
    const parsed = parseExplicitProxyHops(rawHops);
    if (parsed === null || parsed === 0) return null;
    trustedHops = parsed;
  }

  const rawParts = rawXff
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (rawParts.length < trustedHops) return null;

  const targetRaw = rawParts[rawParts.length - trustedHops];
  return normalizeValidatedIp(targetRaw);
}

/**
 * Extracts a spoofing-resistant, canonicalized client IP identifier from request headers
 * according to the active trusted-proxy configuration.
 */
export function getClientIdentifier(
  headers: Pick<Headers, "get">,
  env: Record<string, string | undefined> = process.env
): string {
  const provider = resolveTrustedProxyProvider(env);

  if (provider === "none") {
    return "local";
  }

  if (provider === "cloudflare") {
    return normalizeValidatedIp(headers.get("cf-connecting-ip")) ?? "local";
  }

  if (provider === "vercel") {
    return (
      extractRightmostHeaderIp(headers.get("x-vercel-forwarded-for")) ??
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
      extractXffTrustedHopIp(headers.get("x-forwarded-for"), env) ??
      "local"
    );
  }

  if (provider === "xff") {
    return extractXffTrustedHopIp(headers.get("x-forwarded-for"), env) ?? "local";
  }

  // Non-production local dev/test convenience ("auto" when NODE_ENV !== "production"
  // and no platform or TRUST_PROXY_HOPS was explicitly set).
  for (const headerName of [
    "cf-connecting-ip",
    "x-vercel-forwarded-for",
    "fly-client-ip",
    "x-real-ip",
  ]) {
    const valid = extractRightmostHeaderIp(headers.get(headerName));
    if (valid) return valid;
  }

  return extractXffTrustedHopIp(headers.get("x-forwarded-for"), env) ?? "local";
}

/**
 * Hashes a client identifier (canonical IP address, normalized email, room+actor key, etc.)
 * into a compact, deterministic, non-PII key safe for database storage and logs.
 * Uses HMAC-SHA256 when `RATE_LIMIT_HASH_SECRET` (or `ANIMESDK_SIGN_SECRET`) is set,
 * falling back to domain-separated SHA-256 otherwise (with a production warning).
 */
export function hashRateLimitSubject(
  prefix: "ip" | "email" | "room" | "user",
  rawValue: string,
  env: Record<string, string | undefined> = process.env
): string {
  let normalized = (rawValue || "unknown").trim().toLowerCase();
  if (prefix === "ip") {
    normalized = normalizeValidatedIp(rawValue) ?? normalized;
  }

  const secret = (
    env.RATE_LIMIT_HASH_SECRET ||
    env.ANIMESDK_SIGN_SECRET ||
    ""
  ).trim();

  if (
    env === process.env &&
    env.NODE_ENV === "production" &&
    secret.length < MIN_RATE_LIMIT_HASH_SECRET_LENGTH &&
    !warnedWeakHashSecret
  ) {
    warnedWeakHashSecret = true;
    console.warn(
      "[RateLimit] RATE_LIMIT_HASH_SECRET is unset or shorter than 32 characters in production; configure a 32+ char random secret so hashed IP/email subjects cannot be offline-reversed."
    );
  }

  const digest = secret
    ? crypto
        .createHmac("sha256", secret)
        .update(`nayozu:rl:${prefix}:${normalized}`)
        .digest("hex")
        .slice(0, 32)
    : crypto
        .createHash("sha256")
        .update(`nayozu:rl:${prefix}:${normalized}`)
        .digest("hex")
        .slice(0, 32);

  return `${prefix}_${digest}`;
}

export function resetClientIdentityWarningsForTests(): void {
  warnedUnknownProxyProvider = false;
  warnedUnconfiguredProdProxy = false;
  warnedWeakHashSecret = false;
}
