/**
 * Pure, dependency-free URL and embed security validators for Nayozu media playback.
 * Shared across server, client, and Node security regression tests.
 */

/**
 * Strict allowlist of permitted embed domains to prevent arbitrary iframe injection.
 */
export const ALLOWED_EMBED_DOMAINS: readonly string[] = [
  "youtube.com",
  "www.youtube.com",
  "www.youtube-nocookie.com",
  "youtu.be",
  "player.vimeo.com",
  "vimeo.com",
  "iframe.videodelivery.net",
  "stream.mux.com",
  "archive.org",
];

/**
 * Validates that an embed URL belongs to an authorized, trusted HTTPS provider domain.
 * Rejects insecure HTTP, embedded credentials, non-standard ports, and unlisted hosts.
 */
export function isAllowedEmbedUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  if (/[\x00-\x1f\x7f\s\\]/.test(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    if (parsed.port && parsed.port !== "443") {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    return ALLOWED_EMBED_DOMAINS.some(
      (domain) => hostname === domain || hostname.endsWith(`.${domain}`)
    );
  } catch {
    return false;
  }
}

/**
 * Sanitizes external href URLs (streaming/info/social links) so unsafe schemes
 * like `javascript:`, `data:`, `vbscript:`, or credential-bearing URLs are never rendered.
 */
export function sanitizeExternalHttpUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    if (!parsed.hostname || !parsed.hostname.includes(".")) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Validates a stream or subtitle URL consumed by the client `<video>` / `<track>` element.
 * Permits only same-origin `/api/anime-sdk/proxy?...` URLs or strict `https:` URLs (no `javascript:`/`data:`).
 */
export function isSafeClientMediaUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096 || /[\x00-\x1f\x7f\s\\]/.test(trimmed)) {
    return false;
  }
  if (trimmed.startsWith("/api/anime-sdk/proxy?")) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return Boolean(parsed.hostname && parsed.hostname.includes("."));
  } catch {
    return false;
  }
}

/**
 * Constructs a secure YouTube no-cookie embed URL after strictly validating the ID.
 */
export function buildYouTubeEmbedUrl(
  id: string,
  kind: "video" | "playlist" = "video"
): string {
  const cleaned = String(id ?? "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
  if (cleaned.length < 5 || cleaned.length > 64) {
    return "";
  }
  const safeId = encodeURIComponent(cleaned);
  if (kind === "playlist") {
    return `https://www.youtube-nocookie.com/embed/videoseries?list=${safeId}&rel=0`;
  }
  return `https://www.youtube-nocookie.com/embed/${safeId}?rel=0`;
}
