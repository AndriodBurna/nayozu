/**
 * Nayozu — Interactive Guided App Tour Definition, State Machine & Persistence
 *
 * Pure, dependency-free tour engine helpers shared between `components/app-tour.tsx`
 * and automated Node unit tests.
 */

export const APP_TOUR_VERSION = 1;
export const START_APP_TOUR_EVENT = "nayozu:start-app-tour";

export type AppTourStatus = "not_started" | "completed" | "dismissed";

export interface PersistedAppTourState {
  status: AppTourStatus;
  version: number;
  updatedAt: string;
}

export interface AppTourStep {
  id: string;
  title: string;
  description: string;
  /** Ordered CSS selectors — picks the first visible element on the current viewport. */
  selectors: readonly string[];
  /** Optional route to navigate to when entering this step so users can explore live pages. */
  route?: string;
  /** Preferred tooltip position relative to target when space permits. */
  preferredPlacement?: "bottom" | "top" | "right" | "left" | "center";
  /** Only include when authenticated or always show adapted text. */
  authOnly?: boolean;
}

export interface ViewportRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

/**
 * Builds the ordered tour steps tailored accurately to real existing Nayozu UI elements
 * and the viewer's authentication state. Never highlights non-existent elements.
 */
export function buildAppTourSteps(options: {
  isAuthenticated: boolean;
}): AppTourStep[] {
  const { isAuthenticated } = options;

  const steps: AppTourStep[] = [
    {
      id: "welcome",
      title: "Welcome to Nayozu",
      description:
        "Take a quick interactive tour of Nayozu's anime catalog, anime film community, personal library, Watch Together, and appearance customization. You can skip or restart anytime.",
      selectors: [],
      preferredPlacement: "center",
    },
    {
      id: "anime-catalog",
      title: "Explore the Anime Catalog",
      description:
        "Browse TV anime series, OVAs, and ONAs by genre, popularity, or release season, with episode tracking, subtitles, and quality controls.",
      selectors: ['[data-tour="nav-anime"]', '[data-tour="mobile-nav-anime"]'],
      preferredPlacement: "right",
    },
    {
      id: "movies-catalog",
      title: "Discover Anime Movies",
      description:
        "Explore feature-length anime films by popularity, genre, and release year. Track films in your watchlist, mark them watched, watch official trailers, and join film discussions.",
      selectors: ['[data-tour="nav-movies"]', '[data-tour="mobile-nav-movies"]'],
      preferredPlacement: "right",
    },
    {
      id: "library-watchlist",
      title: isAuthenticated
        ? "Your Library & Watchlist"
        : "Track Your Watchlist & Reading List",
      description: isAuthenticated
        ? "Keep your Watchlist, Reading List, Favorites, and History organized in one place with instant progress syncing."
        : "Sign in anytime to unlock your personal Watchlist, Reading List, Favorites, and History synced across devices.",
      selectors: isAuthenticated
        ? ['[data-tour="nav-library"]']
        : ['[data-tour="header-auth"]'],
      preferredPlacement: isAuthenticated ? "right" : "bottom",
    },
    {
      id: "community",
      title: "Community, Reviews & Discussions",
      description:
        "Share 10-star ratings, write reviews with spoiler tags, and join anime and film community discussions.",
      selectors: ['[data-tour="nav-community"]'],
      preferredPlacement: "right",
    },
    {
      id: "friends-watch-together",
      title: "Friends & Watch Together",
      description:
        "Open the Community Panel to see friend activity, send Watch Together invitations, and jump into synchronized rooms.",
      selectors: [
        '[data-tour="right-panel-toggle"]',
        '[data-tour="nav-watch-together"]',
      ],
      preferredPlacement: "bottom",
    },
  ];

  if (isAuthenticated) {
    steps.push({
      id: "notifications",
      title: "Activity & Notifications",
      description:
        "Stay updated on incoming friend requests, accepted invitations, and Watch Together room invites right from the top bar.",
      selectors: ['[data-tour="header-notifications"]'],
      preferredPlacement: "bottom",
    });
  }

  steps.push(
    {
      id: "appearance",
      title: "Personalize Your Appearance",
      description:
        "Choose from 17 preset accent colours or enter any custom 6-digit HEX colour. You can also restart this tour from here anytime.",
      selectors: ['[data-tour="accent-settings-trigger"]'],
      preferredPlacement: "bottom",
    },
    {
      id: "settings",
      title: "Settings & Profile Preferences",
      description: isAuthenticated
        ? "Visit Settings to customize your theme mode, accent colour, profile privacy, notifications, and account security."
        : "Sign in anytime to unlock full Settings for profile privacy, notifications, account security, and cross-device appearance sync.",
      selectors: isAuthenticated
        ? ['[data-tour="nav-settings"]', '[data-tour="accent-settings-trigger"]']
        : ['[data-tour="accent-settings-trigger"]'],
      ...(isAuthenticated ? { route: "/settings" } : {}),
      preferredPlacement: isAuthenticated ? "right" : "bottom",
    },
    {
      id: "finish",
      title: "You're Ready to Explore Nayozu",
      description:
        "Everything is set up. Dive into an anime series, browse feature films, customize your theme, or connect with the community.",
      selectors: [],
      preferredPlacement: "center",
    }
  );

  return steps;
}

export function getTourStorageKey(userId: string | null | undefined): string {
  return `nayozu:app-tour:${userId ? userId : "guest"}`;
}

export function readPersistedTourState(
  userId: string | null | undefined,
  storage?: Pick<Storage, "getItem"> | null
): PersistedAppTourState | null {
  const store =
    storage ?? (typeof window !== "undefined" ? window.localStorage : null);
  if (!store) return null;
  try {
    const raw = store.getItem(getTourStorageKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedAppTourState>;
    if (
      parsed &&
      (parsed.status === "completed" ||
        parsed.status === "dismissed" ||
        parsed.status === "not_started") &&
      typeof parsed.version === "number"
    ) {
      return {
        status: parsed.status,
        version: parsed.version,
        updatedAt:
          typeof parsed.updatedAt === "string"
            ? parsed.updatedAt
            : new Date().toISOString(),
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function writePersistedTourState(
  userId: string | null | undefined,
  status: AppTourStatus,
  storage?: Pick<Storage, "setItem"> | null
): PersistedAppTourState {
  const payload: PersistedAppTourState = {
    status,
    version: APP_TOUR_VERSION,
    updatedAt: new Date().toISOString(),
  };
  const store =
    storage ?? (typeof window !== "undefined" ? window.localStorage : null);
  if (store) {
    try {
      store.setItem(getTourStorageKey(userId), JSON.stringify(payload));
    } catch {
      /* ignore storage errors */
    }
  }
  return payload;
}

/**
 * Pure step index transition reducer for Next / Back / Jump operations.
 */
export function advanceTourIndex(
  currentIndex: number,
  direction: "next" | "back",
  totalSteps: number
): { nextIndex: number; finished: boolean } {
  if (totalSteps <= 0) return { nextIndex: 0, finished: true };
  if (direction === "back") {
    return { nextIndex: Math.max(0, currentIndex - 1), finished: false };
  }
  if (currentIndex >= totalSteps - 1) {
    return { nextIndex: totalSteps - 1, finished: true };
  }
  return { nextIndex: currentIndex + 1, finished: false };
}

/**
 * Computes clamped viewport coordinates for the tour tooltip card so it stays
 * completely inside the viewport on both desktop and narrow mobile screens.
 */
export function computeTooltipPosition(params: {
  targetRect: ViewportRect | null;
  viewportWidth: number;
  viewportHeight: number;
  cardWidth: number;
  cardHeight: number;
  preferredPlacement?: "bottom" | "top" | "right" | "left" | "center";
}): { top: number; left: number; centered: boolean } {
  const margin = 14;
  const gap = 14;
  const vw = Math.max(params.viewportWidth, 320);
  const vh = Math.max(params.viewportHeight, 480);
  const cw = Math.min(params.cardWidth, vw - margin * 2);
  const ch = Math.min(params.cardHeight, vh - margin * 2);

  if (!params.targetRect || params.preferredPlacement === "center") {
    return {
      top: Math.max(margin, Math.round((vh - ch) / 2)),
      left: Math.max(margin, Math.round((vw - cw) / 2)),
      centered: true,
    };
  }

  const t = params.targetRect;
  const pref = params.preferredPlacement ?? "bottom";

  let top = t.top + t.height + gap;
  let left = t.left;

  if (pref === "right" && t.left + t.width + gap + cw <= vw - margin) {
    left = t.left + t.width + gap;
    top = t.top + t.height / 2 - ch / 2;
  } else if (pref === "left" && t.left - gap - cw >= margin) {
    left = t.left - gap - cw;
    top = t.top + t.height / 2 - ch / 2;
  } else if (pref === "top" && t.top - gap - ch >= margin) {
    top = t.top - gap - ch;
    left = t.left + t.width / 2 - cw / 2;
  } else if (t.top + t.height + gap + ch <= vh - margin) {
    // Bottom placement fits
    top = t.top + t.height + gap;
    left = t.left + t.width / 2 - cw / 2;
  } else if (t.top - gap - ch >= margin) {
    // Flip above target
    top = t.top - gap - ch;
    left = t.left + t.width / 2 - cw / 2;
  } else {
    // Fallback centered so card is never cut off
    return {
      top: Math.max(margin, Math.round((vh - ch) / 2)),
      left: Math.max(margin, Math.round((vw - cw) / 2)),
      centered: true,
    };
  }

  const clampedLeft = Math.min(Math.max(margin, Math.round(left)), vw - cw - margin);
  const clampedTop = Math.min(Math.max(margin, Math.round(top)), vh - ch - margin);

  return { top: clampedTop, left: clampedLeft, centered: false };
}
