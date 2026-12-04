/**
 * Nayozu — Accent Colour Presets, Custom 6-Digit HEX Validation & Contrast Engine
 *
 * Single source of truth shared across AccentSettings popover, /settings Appearance tab,
 * server preference sanitization, global hydration, and unit tests.
 */

export type AccentPresetId =
  | "purple"
  | "emerald"
  | "blue"
  | "pink"
  | "amber"
  | "red"
  | "white"
  | "cyber-teal"
  | "neon-ember"
  | "lavender-dream"
  | "golden-aura"
  | "electric-cyan"
  | "crimson-pulse"
  | "sakura-rose"
  | "midnight-indigo"
  | "lime-neon"
  | "ice-blue";

/**
 * Valid accent value: either a named preset ID or a normalized uppercase 6-digit HEX string (`#RRGGBB`).
 */
export type AccentColorValue = AccentPresetId | `#${string}`;

export interface AccentPresetDefinition {
  id: AccentPresetId;
  label: string;
  hex: `#${string}`;
  description: string;
  hsl: string;
  foregroundHsl: string;
  isLightSwatch?: boolean;
}

export const DEFAULT_ACCENT_COLOR: AccentPresetId = "purple";
export const ACCENT_STORAGE_KEY = "nayozu-accent";
export const ACCENT_CHANGE_EVENT = "nayozu:accent-changed";

const HEX_6_REGEX = /^#?([0-9a-fA-F]{6})$/;

/**
 * Validates and normalizes a 6-digit HEX colour string into canonical uppercase `#RRGGBB`.
 * Returns `null` for invalid inputs (3-digit, alpha, non-hex, empty, or injection payloads).
 */
export function normalizeHexColor(raw: unknown): `#${string}` | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = trimmed.match(HEX_6_REGEX);
  if (!match) return null;
  return `#${match[1].toUpperCase()}` as `#${string}`;
}

/**
 * Converts a valid `#RRGGBB` HEX colour into Tailwind CSS HSL triplet (`"H S% L%"`).
 */
export function hexToHslComponents(hex: string): string {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return "254 90% 62%";

  const r = Number.parseInt(normalized.slice(1, 3), 16) / 255;
  const g = Number.parseInt(normalized.slice(3, 5), 16) / 255;
  const b = Number.parseInt(normalized.slice(5, 7), 16) / 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;

  let h = 0;
  if (delta !== 0) {
    if (max === r) {
      h = ((g - b) / delta) % 6;
    } else if (max === g) {
      h = (b - r) / delta + 2;
    } else {
      h = (r - g) / delta + 4;
    }
    h = Math.round(h * 60);
    if (h < 0) h += 360;
  }

  const l = (max + min) / 2;
  const s = delta === 0 ? 0 : delta / (1 - Math.abs(2 * l - 1));

  return `${h} ${Math.round(s * 100)}% ${Math.round(l * 100)}%`;
}

/**
 * Computes WCAG 2.1 relative luminance in `[0, 1]` for a 6-digit HEX colour.
 */
export function getRelativeLuminance(hex: string): number {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return 0;

  const channels = [
    Number.parseInt(normalized.slice(1, 3), 16) / 255,
    Number.parseInt(normalized.slice(3, 5), 16) / 255,
    Number.parseInt(normalized.slice(5, 7), 16) / 255,
  ].map((c) =>
    c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  );

  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

/**
 * Returns a high-contrast foreground HSL triplet (dark slate vs pure white)
 * so text and icons on accent buttons/badges always remain legible.
 */
export function getReadableForegroundHsl(hex: string): string {
  const lum = getRelativeLuminance(hex);
  return lum > 0.36 ? "223 50% 7%" : "0 0% 100%";
}

export function isLightHexColor(hex: string): boolean {
  return getRelativeLuminance(hex) > 0.36;
}

export const ACCENT_PRESETS: readonly AccentPresetDefinition[] = Object.freeze([
  // Existing 7 default presets (preserved)
  {
    id: "emerald",
    label: "Emerald",
    hex: "#10B981",
    description: "Fresh mint & emerald glow",
    hsl: "158 64% 52%",
    foregroundHsl: "160 84% 5%",
    isLightSwatch: false,
  },
  {
    id: "blue",
    label: "Blue",
    hex: "#3B82F6",
    description: "Crisp ocean & sky highlights",
    hsl: "217 91% 60%",
    foregroundHsl: "0 0% 100%",
    isLightSwatch: false,
  },
  {
    id: "purple",
    label: "Purple",
    hex: "#8B5CF6",
    description: "Nayozu signature neon violet",
    hsl: "254 90% 62%",
    foregroundHsl: "0 0% 100%",
    isLightSwatch: false,
  },
  {
    id: "pink",
    label: "Pink",
    hex: "#EC4899",
    description: "Vibrant magenta & sakura accents",
    hsl: "330 81% 60%",
    foregroundHsl: "0 0% 100%",
    isLightSwatch: false,
  },
  {
    id: "amber",
    label: "Amber",
    hex: "#F59E0B",
    description: "Warm gold & sunset contrast",
    hsl: "38 92% 50%",
    foregroundHsl: "48 96% 6%",
    isLightSwatch: true,
  },
  {
    id: "red",
    label: "Red",
    hex: "#EF4444",
    description: "High-energy action crimson",
    hsl: "0 84% 60%",
    foregroundHsl: "0 0% 100%",
    isLightSwatch: false,
  },
  {
    id: "white",
    label: "White",
    hex: "#F8FAFC",
    description: "Minimalist high-contrast monochrome",
    hsl: "0 0% 98%",
    foregroundHsl: "223 50% 7%",
    isLightSwatch: true,
  },

  // 10 Expanded Presets
  {
    id: "cyber-teal",
    label: "Cyber Teal",
    hex: "#00D1C1",
    description: "Electric aqua & cyberpunk teal",
    hsl: hexToHslComponents("#00D1C1"),
    foregroundHsl: getReadableForegroundHsl("#00D1C1"),
    isLightSwatch: isLightHexColor("#00D1C1"),
  },
  {
    id: "neon-ember",
    label: "Neon Ember",
    hex: "#FF6B35",
    description: "Blazing tangerine & ember flame",
    hsl: hexToHslComponents("#FF6B35"),
    foregroundHsl: getReadableForegroundHsl("#FF6B35"),
    isLightSwatch: isLightHexColor("#FF6B35"),
  },
  {
    id: "lavender-dream",
    label: "Lavender Dream",
    hex: "#B794F6",
    description: "Soft pastel violet & dreamlight",
    hsl: hexToHslComponents("#B794F6"),
    foregroundHsl: getReadableForegroundHsl("#B794F6"),
    isLightSwatch: isLightHexColor("#B794F6"),
  },
  {
    id: "golden-aura",
    label: "Golden Aura",
    hex: "#F5C451",
    description: "Radiant gold & championship sheen",
    hsl: hexToHslComponents("#F5C451"),
    foregroundHsl: getReadableForegroundHsl("#F5C451"),
    isLightSwatch: isLightHexColor("#F5C451"),
  },
  {
    id: "electric-cyan",
    label: "Electric Cyan",
    hex: "#00BFFF",
    description: "High-voltage azure neon glow",
    hsl: hexToHslComponents("#00BFFF"),
    foregroundHsl: getReadableForegroundHsl("#00BFFF"),
    isLightSwatch: isLightHexColor("#00BFFF"),
  },
  {
    id: "crimson-pulse",
    label: "Crimson Pulse",
    hex: "#DC143C",
    description: "Deep dramatic anime crimson",
    hsl: hexToHslComponents("#DC143C"),
    foregroundHsl: getReadableForegroundHsl("#DC143C"),
    isLightSwatch: isLightHexColor("#DC143C"),
  },
  {
    id: "sakura-rose",
    label: "Sakura Rose",
    hex: "#FF8FAB",
    description: "Delicate blossom pink highlights",
    hsl: hexToHslComponents("#FF8FAB"),
    foregroundHsl: getReadableForegroundHsl("#FF8FAB"),
    isLightSwatch: isLightHexColor("#FF8FAB"),
  },
  {
    id: "midnight-indigo",
    label: "Midnight Indigo",
    hex: "#6366F1",
    description: "Deep twilight indigo brilliance",
    hsl: hexToHslComponents("#6366F1"),
    foregroundHsl: getReadableForegroundHsl("#6366F1"),
    isLightSwatch: isLightHexColor("#6366F1"),
  },
  {
    id: "lime-neon",
    label: "Lime Neon",
    hex: "#A3E635",
    description: "Hyper-vivid cyber lime energy",
    hsl: hexToHslComponents("#A3E635"),
    foregroundHsl: getReadableForegroundHsl("#A3E635"),
    isLightSwatch: isLightHexColor("#A3E635"),
  },
  {
    id: "ice-blue",
    label: "Ice Blue",
    hex: "#7DD3FC",
    description: "Frosted glacial sky accent",
    hsl: hexToHslComponents("#7DD3FC"),
    foregroundHsl: getReadableForegroundHsl("#7DD3FC"),
    isLightSwatch: isLightHexColor("#7DD3FC"),
  },
]);

const PRESET_MAP = new Map<string, AccentPresetDefinition>(
  ACCENT_PRESETS.map((preset) => [preset.id, preset])
);

export function getAccentPreset(id: string | null | undefined): AccentPresetDefinition | null {
  if (!id || typeof id !== "string") return null;
  return PRESET_MAP.get(id.trim().toLowerCase()) ?? null;
}

export function isValidAccentColor(raw: unknown): raw is AccentColorValue {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (PRESET_MAP.has(trimmed.toLowerCase())) return true;
  return normalizeHexColor(trimmed) !== null;
}

/**
 * Sanitizes any persisted or user-supplied accent value into either a valid preset ID
 * or a canonical uppercase `#RRGGBB` HEX string, falling back safely to `"purple"`.
 */
export function sanitizeAccentColor(raw: unknown): AccentColorValue {
  if (typeof raw !== "string") return DEFAULT_ACCENT_COLOR;
  const trimmed = raw.trim();
  const preset = PRESET_MAP.get(trimmed.toLowerCase());
  if (preset) return preset.id;
  const hex = normalizeHexColor(trimmed);
  if (hex) return hex;
  return DEFAULT_ACCENT_COLOR;
}

export function resolveAccentHex(value: AccentColorValue | string | null | undefined): `#${string}` {
  const safe = sanitizeAccentColor(value);
  const preset = getAccentPreset(safe);
  return preset ? preset.hex : (safe as `#${string}`);
}

export function resolveAccentLabel(value: AccentColorValue | string | null | undefined): string {
  const safe = sanitizeAccentColor(value);
  const preset = getAccentPreset(safe);
  return preset ? preset.label : `Custom (${safe})`;
}

/**
 * Applies a validated preset or custom HEX accent colour cleanly to `document.documentElement`.
 * Presets set `data-accent="<id>"` and clear inline overrides; custom HEX values set
 * `data-accent="custom"` and apply computed `--primary`, `--primary-foreground`, and `--ring`.
 */
export function applyAccentColorToDocument(rawValue: unknown): AccentColorValue {
  const safe = sanitizeAccentColor(rawValue);
  if (typeof document === "undefined") return safe;

  const root = document.documentElement;
  const preset = getAccentPreset(safe);

  if (preset) {
    root.setAttribute("data-accent", preset.id);
    root.style.removeProperty("--primary");
    root.style.removeProperty("--primary-foreground");
    root.style.removeProperty("--ring");
  } else {
    const hsl = hexToHslComponents(safe);
    const fgHsl = getReadableForegroundHsl(safe);
    root.setAttribute("data-accent", "custom");
    root.style.setProperty("--primary", hsl);
    root.style.setProperty("--primary-foreground", fgHsl);
    root.style.setProperty("--ring", hsl);
  }

  return safe;
}

export function saveAccentToLocalStorage(rawValue: unknown): AccentColorValue {
  const safe = sanitizeAccentColor(rawValue);
  try {
    if (typeof window !== "undefined") {
      localStorage.setItem(ACCENT_STORAGE_KEY, safe);
      window.dispatchEvent(
        new CustomEvent(ACCENT_CHANGE_EVENT, { detail: { accentColor: safe } })
      );
    }
  } catch {
    /* ignore storage restrictions */
  }
  return safe;
}

export function readAccentFromLocalStorage(): AccentColorValue | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = localStorage.getItem(ACCENT_STORAGE_KEY);
    if (!raw || !isValidAccentColor(raw)) return null;
    return sanitizeAccentColor(raw);
  } catch {
    return null;
  }
}
