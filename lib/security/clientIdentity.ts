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
 *     - "cloudflare" : trusts ONLY `cf-connecting-ip`
 *     - "vercel"     : trusts ONLY `x-vercel-forwarded-for` (rightmost edge-appended IP)
 *     - "fly"        : trusts ONLY `fly-client-ip`
 *     - "nginx"      : trusts `x-real-ip`, else rightmost `x-forwarded-for` hop
 *     - "xff"        : trusts ONLY `x-forwarded-for` rightmost `TRUST_PROXY_HOPS`
 *     - "none"       : trusts NO forwarded headers (always returns "local")
 *     - "auto" (default): auto-detects Vercel (`VERCEL=1`) or Fly (`FLY_APP_NAME`);
 *                         returns "local" if `TRUST_PROXY_HOPS=0`; otherwise falls back
 *                         to verified single-IP headers / rightmost `x-forwarded-for`
 *                         for local/custom setups.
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

export function normalizeValidatedIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let trimmed = raw.trim().replace(/^\[|\]$/g, "");
  if (!trimmed || trimmed.length > 64) return null;
  // Normalize IPv4-mapped IPv6 addresses (e.g. ::ffff:203.0.113.50 -> 203.0.113.50)
  // so an attacker cannot bypass IP limits by toggling IPv4 vs IPv4-mapped IPv6 form.
  if (trimmed.toLowerCase().startsWith("::ffff:")) {
    const v4Candidate = trimmed.slice(7);
    if (net.isIPv4(v4Candidate)) {
      trimmed = v4Candidate;
    }
  }
  return net.isIP(trimmed) !== 0 ? trimmed.toLowerCase() : null;
}

export function resolveTrustedProxyProvider(
  env: Record<string, string | undefined> = process.env
): TrustedProxyProvider {
  const raw = (env.TRUSTED_PROXY_PROVIDER || "").trim().toLowerCase();
  if (raw && VALID_PROVIDERS.has(raw as TrustedProxyProvider)) {
    return raw as TrustedProxyProvider;
  }

  // Explicit TRUST_PROXY_HOPS=0 disables all proxy header trust
  if ((env.TRUST_PROXY_HOPS || "").trim() === "0") {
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

  return "auto";
}

function extractRightmostHeaderIp(raw: string | null): string | null {
  if (!raw) return null;
  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const chosen = parts.length > 0 ? parts[parts.length - 1] : raw;
  return normalizeValidatedIp(chosen);
}

function extractXffTrustedHopIp(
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
 * Extracts a spoofing-resistant client IP identifier from request headers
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

  // provider === "auto" (unidentified custom proxy / local dev):
  // Prefer single-IP platform headers when present, then rightmost XFF hop.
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
 * Hashes a client identifier (IP address, normalized email, etc.) into a compact,
 * deterministic, non-PII key safe for database storage and logs.
 * Uses HMAC-SHA256 when `RATE_LIMIT_HASH_SECRET` (or `ANIMESDK_SIGN_SECRET`) is set,
 * falling back to domain-separated SHA-256 otherwise.
 */
export function hashRateLimitSubject(
  prefix: "ip" | "email" | "room",
  rawValue: string,
  env: Record<string, string | undefined> = process.env
): string {
  const normalized = (rawValue || "unknown").trim().toLowerCase();
  const secret = (
    env.RATE_LIMIT_HASH_SECRET ||
    env.ANIMESDK_SIGN_SECRET ||
    ""
  ).trim();

  const digest = secret
    ? crypto
        .createHmac("sha256", secret)
        .update(`nayozu:rl:${prefix}:${normalized}`)
        .digest("hex")
        .slice(0, 24)
    : crypto
        .createHash("sha256")
        .update(`nayozu:rl:${prefix}:${normalized}`)
        .digest("hex")
        .slice(0, 24);

  return `${prefix}_${digest}`;
}
