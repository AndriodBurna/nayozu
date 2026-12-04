"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import {
  ChevronLeft,
  ChevronRight,
  Compass,
  Sparkles,
  X,
} from "lucide-react";
import { useShell } from "@/components/shell-context";
import { updateUserPreferencesAction } from "@/app/settings/actions";
import {
  advanceTourIndex,
  APP_TOUR_VERSION,
  buildAppTourSteps,
  computeTooltipPosition,
  START_APP_TOUR_EVENT,
  writePersistedTourState,
  type AppTourStatus,
  type ViewportRect,
} from "@/lib/tour/appTour";

function findFirstVisibleTarget(selectors: readonly string[]): HTMLElement | null {
  if (typeof document === "undefined" || selectors.length === 0) return null;
  for (const selector of selectors) {
    const matches = document.querySelectorAll<HTMLElement>(selector);
    for (const el of matches) {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return el;
      }
    }
  }
  return null;
}

export default function AppTour() {
  const router = useRouter();
  const pathname = usePathname();
  const { user, closeLeft, closeRight, setImmersiveMode } = useShell();

  const [active, setActive] = useState(false);
  const [stepIndex, setStepIndex] = useState(0);
  const [targetRect, setTargetRect] = useState<ViewportRect | null>(null);
  const [viewport, setViewport] = useState({ width: 1280, height: 800 });

  const cardRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);

  const steps = useMemo(
    () => buildAppTourSteps({ isAuthenticated: Boolean(user) }),
    [user]
  );

  const currentStep = steps[Math.min(stepIndex, Math.max(steps.length - 1, 0))] ?? null;

  const persistStatus = useCallback(
    (status: AppTourStatus) => {
      const saved = writePersistedTourState(user?.id ?? null, status);
      if (user) {
        void updateUserPreferencesAction({
          appTour: {
            status: saved.status,
            version: APP_TOUR_VERSION,
            updatedAt: saved.updatedAt,
          },
        }).catch(() => {
          /* localStorage already updated */
        });
      }
    },
    [user]
  );

  const closeTour = useCallback(
    (status: "completed" | "dismissed") => {
      setActive(false);
      setTargetRect(null);
      setStepIndex(0);
      persistStatus(status);
    },
    [persistStatus]
  );

  const startTour = useCallback(() => {
    // Ensure drawers and immersive mode do not obscure the guided tour
    setImmersiveMode(false);
    closeLeft();
    closeRight();
    setStepIndex(0);
    setActive(true);
  }, [closeLeft, closeRight, setImmersiveMode]);

  // Listen for global "Take the app tour" trigger from AccentSettings & /settings
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onStart = () => startTour();
    window.addEventListener(START_APP_TOUR_EVENT, onStart);
    return () => {
      window.removeEventListener(START_APP_TOUR_EVENT, onStart);
    };
  }, [startTour]);

  // Measure target element & viewport safely on step/route/scroll/resize changes
  const measureTarget = useCallback(() => {
    if (!active || !currentStep || typeof window === "undefined") return;
    setViewport({ width: window.innerWidth, height: window.innerHeight });

    if (currentStep.selectors.length === 0) {
      setTargetRect(null);
      return;
    }

    const el = findFirstVisibleTarget(currentStep.selectors);
    if (!el) {
      setTargetRect(null);
      return;
    }

    const rect = el.getBoundingClientRect();
    setTargetRect({
      top: rect.top,
      left: rect.left,
      width: rect.width,
      height: rect.height,
    });
  }, [active, currentStep]);

  // Handle optional step route navigation & smooth target scroll
  useEffect(() => {
    if (!active || !currentStep) return;

    if (currentStep.route && pathname !== currentStep.route) {
      router.push(currentStep.route);
    }

    const scrollAndMeasure = () => {
      const el = findFirstVisibleTarget(currentStep.selectors);
      if (el) {
        const rect = el.getBoundingClientRect();
        const inView =
          rect.top >= 64 &&
          rect.bottom <= window.innerHeight - 24 &&
          rect.left >= 0 &&
          rect.right <= window.innerWidth;
        if (!inView) {
          try {
            el.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
          } catch {
            /* ignore */
          }
        }
      }
      measureTarget();
    };

    const timerA = window.setTimeout(scrollAndMeasure, 80);
    const timerB = window.setTimeout(measureTarget, 380);

    const scheduleMeasure = () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
      }
      rafRef.current = window.requestAnimationFrame(() => {
        measureTarget();
        rafRef.current = null;
      });
    };

    window.addEventListener("resize", scheduleMeasure, { passive: true });
    window.addEventListener("scroll", scheduleMeasure, true);

    return () => {
      window.clearTimeout(timerA);
      window.clearTimeout(timerB);
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      window.removeEventListener("resize", scheduleMeasure);
      window.removeEventListener("scroll", scheduleMeasure, true);
    };
  }, [active, currentStep, pathname, router, measureTarget]);

  const handleNext = useCallback(() => {
    const { nextIndex, finished } = advanceTourIndex(stepIndex, "next", steps.length);
    if (finished) {
      closeTour("completed");
    } else {
      setStepIndex(nextIndex);
    }
  }, [stepIndex, steps.length, closeTour]);

  const handleBack = useCallback(() => {
    const { nextIndex } = advanceTourIndex(stepIndex, "back", steps.length);
    setStepIndex(nextIndex);
  }, [stepIndex, steps.length]);

  // Keyboard navigation & Escape dismissal
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeTour("dismissed");
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        handleNext();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        handleBack();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, closeTour, handleNext, handleBack]);

  if (!active || !currentStep) {
    return null;
  }

  const cardWidth = Math.min(360, viewport.width - 28);
  const cardHeight = cardRef.current?.offsetHeight || 235;
  const pos = computeTooltipPosition({
    targetRect,
    viewportWidth: viewport.width,
    viewportHeight: viewport.height,
    cardWidth,
    cardHeight,
    preferredPlacement: currentStep.preferredPlacement,
  });

  const isFirst = stepIndex === 0;
  const isLast = stepIndex >= steps.length - 1;
  const progressPct = Math.round(((stepIndex + 1) / steps.length) * 100);
  const pad = 6;

  return (
    <div
      data-testid="app-tour-overlay"
      className="fixed inset-0 z-[100] pointer-events-none"
      aria-live="polite"
    >
      {/* Subtle dark backdrop (clicking backdrop skips so overlay never permanently blocks UI) */}
      <div
        className="fixed inset-0 bg-black/65 pointer-events-auto transition-opacity"
        onClick={() => closeTour("dismissed")}
        aria-hidden="true"
      />

      {/* Spotlight highlight frame around live target element */}
      {targetRect && (
        <div
          data-testid="app-tour-spotlight"
          aria-hidden="true"
          className="fixed z-[101] rounded-2xl border-2 border-primary pointer-events-none transition-all duration-200"
          style={{
            top: Math.max(4, targetRect.top - pad),
            left: Math.max(4, targetRect.left - pad),
            width: targetRect.width + pad * 2,
            height: targetRect.height + pad * 2,
            boxShadow:
              "0 0 0 9999px rgba(6, 9, 18, 0.72), 0 0 24px 2px hsl(var(--primary) / 0.55)",
          }}
        />
      )}

      {/* Interactive Tooltip Card */}
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-label={`App tour step ${stepIndex + 1} of ${steps.length}: ${currentStep.title}`}
        data-testid="app-tour-card"
        className="fixed z-[102] pointer-events-auto rounded-2xl border border-[#263050] bg-[#101526] p-5 shadow-2xl shadow-black/90 transition-all duration-200"
        style={{
          top: pos.top,
          left: pos.left,
          width: cardWidth,
        }}
      >
        {/* Top Row: Step Counter + Close */}
        <div className="flex items-center justify-between gap-2 mb-3">
          <div className="inline-flex items-center gap-1.5 rounded-full bg-primary/15 px-2.5 py-0.5 text-[11px] font-bold text-primary">
            {isLast ? (
              <Sparkles className="h-3 w-3" aria-hidden="true" />
            ) : (
              <Compass className="h-3 w-3" aria-hidden="true" />
            )}
            <span data-testid="app-tour-progress">
              Step {stepIndex + 1} of {steps.length}
            </span>
          </div>

          <button
            type="button"
            onClick={() => closeTour("dismissed")}
            aria-label="Close app tour"
            className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/10 hover:text-white transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Progress Bar */}
        <div className="mb-3.5 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
          <div
            className="h-full rounded-full bg-primary transition-all duration-200"
            style={{ width: `${progressPct}%` }}
          />
        </div>

        {/* Title & Description */}
        <h2
          data-testid="app-tour-title"
          className="text-base font-extrabold tracking-tight text-white"
        >
          {currentStep.title}
        </h2>
        <p className="mt-1.5 text-xs leading-relaxed text-zinc-300">
          {currentStep.description}
        </p>

        {/* Action Controls */}
        <div className="mt-5 flex items-center justify-between gap-2">
          <button
            type="button"
            data-testid="app-tour-skip"
            onClick={() => closeTour("dismissed")}
            className="text-xs font-medium text-zinc-400 hover:text-white transition-colors"
          >
            Skip Tour
          </button>

          <div className="flex items-center gap-2">
            {!isFirst && (
              <button
                type="button"
                data-testid="app-tour-back"
                onClick={handleBack}
                className="inline-flex items-center gap-1 rounded-xl border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-semibold text-zinc-200 hover:bg-white/10 transition-colors"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                Back
              </button>
            )}

            <button
              type="button"
              data-testid={isLast ? "app-tour-finish" : "app-tour-next"}
              onClick={handleNext}
              className="inline-flex items-center gap-1 rounded-xl bg-primary px-4 py-1.5 text-xs font-bold text-primary-foreground shadow-md shadow-primary/25 hover:brightness-110 transition-all"
            >
              <span>{isLast ? "Finish" : "Next"}</span>
              {!isLast && <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
