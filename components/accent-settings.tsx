"use client";

import { useEffect, useState, useTransition } from "react";
import { Settings, Check, Sparkles, Compass } from "lucide-react";
import Link from "next/link";
import { useShell } from "@/components/shell-context";
import { updateUserPreferencesAction } from "@/app/settings/actions";
import {
  ACCENT_CHANGE_EVENT,
  ACCENT_PRESETS,
  applyAccentColorToDocument,
  DEFAULT_ACCENT_COLOR,
  getAccentPreset,
  isLightHexColor,
  normalizeHexColor,
  readAccentFromLocalStorage,
  resolveAccentHex,
  saveAccentToLocalStorage,
  type AccentColorValue,
} from "@/lib/theme/accent";

export default function AccentSettings() {
  const { user } = useShell();
  const [open, setOpen] = useState(false);
  const [currentAccent, setCurrentAccent] =
    useState<AccentColorValue>(DEFAULT_ACCENT_COLOR);
  const [hexInput, setHexInput] = useState<string>("#8B5CF6");
  const [hexError, setHexError] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  useEffect(() => {
    const saved = readAccentFromLocalStorage() ?? DEFAULT_ACCENT_COLOR;
    setCurrentAccent(saved);
    setHexInput(resolveAccentHex(saved));
    applyAccentColorToDocument(saved);

    const onAccentChanged = (e: Event) => {
      const next = (e as CustomEvent<{ accentColor?: AccentColorValue }>).detail
        ?.accentColor;
      if (next) {
        setCurrentAccent(next);
        setHexInput(resolveAccentHex(next));
        setHexError(null);
      }
    };
    window.addEventListener(ACCENT_CHANGE_EVENT, onAccentChanged);
    return () => {
      window.removeEventListener(ACCENT_CHANGE_EVENT, onAccentChanged);
    };
  }, []);

  const commitAccent = (value: AccentColorValue) => {
    const applied = applyAccentColorToDocument(value);
    saveAccentToLocalStorage(applied);
    setCurrentAccent(applied);
    setHexInput(resolveAccentHex(applied));
    setHexError(null);

    if (user) {
      startTransition(async () => {
        try {
          await updateUserPreferencesAction({ accentColor: applied });
        } catch {
          /* local storage already updated */
        }
      });
    }
  };

  const handleApplyHex = (raw: string) => {
    const normalized = normalizeHexColor(raw);
    if (!normalized) {
      setHexError("Enter a valid 6-digit HEX (e.g. #00D1C1).");
      return;
    }
    commitAccent(normalized);
  };

  const handleStartTour = () => {
    setOpen(false);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("nayozu:start-app-tour"));
    }
  };

  const isCustomActive = !getAccentPreset(currentAccent);
  const activeHex = resolveAccentHex(currentAccent);

  return (
    <div className="relative">
      <button
        type="button"
        data-tour="accent-settings-trigger"
        onClick={() => setOpen((prev) => !prev)}
        className="flex h-9 w-9 items-center justify-center rounded-xl text-zinc-400 hover:bg-[#151a2a] hover:text-white transition-colors"
        aria-label="Appearance & Settings"
        aria-expanded={open}
        aria-haspopup="dialog"
      >
        <Settings className="h-5 w-5" />
      </button>

      {open && (
        <>
          {/* Backdrop to close popup */}
          <div
            className="fixed inset-0 z-40"
            onClick={() => setOpen(false)}
          />

          <div
            role="dialog"
            aria-label="Appearance & accent colour settings"
            className="absolute right-0 top-11 z-50 w-72 rounded-2xl border border-[#232a42] bg-[#121626] p-4 shadow-2xl shadow-black/80 backdrop-blur-xl"
          >
            <div className="flex items-center justify-between mb-3">
              <p className="text-xs font-semibold text-zinc-300">
                Accent colour
              </p>
              <span className="font-mono text-[10px] text-zinc-400">
                {activeHex}
              </span>
            </div>

            {/* Compact Swatch Grid (7 default + 10 expanded presets) */}
            <div className="grid grid-cols-6 gap-2 mb-3.5">
              {ACCENT_PRESETS.map((c) => {
                const isSelected = currentAccent === c.id;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => commitAccent(c.id)}
                    className={`relative flex h-7 w-7 items-center justify-center rounded-full transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      isSelected ? "ring-2 ring-white ring-offset-2 ring-offset-[#121626]" : ""
                    }`}
                    style={{ backgroundColor: c.hex }}
                    title={`${c.label} (${c.hex})`}
                    aria-label={`Select ${c.label} accent colour`}
                    aria-pressed={isSelected}
                  >
                    {isSelected && (
                      <Check
                        className={`h-3.5 w-3.5 stroke-[3] ${
                          c.isLightSwatch ? "text-zinc-900" : "text-white"
                        }`}
                      />
                    )}
                  </button>
                );
              })}

              {/* Visual Custom Picker Swatch in last grid cell */}
              <label
                title="Pick custom colour"
                aria-label="Pick custom accent colour"
                className={`relative flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-dashed border-white/30 transition-transform hover:scale-110 ${
                  isCustomActive
                    ? "ring-2 ring-white ring-offset-2 ring-offset-[#121626]"
                    : ""
                }`}
                style={{
                  background: isCustomActive
                    ? activeHex
                    : "conic-gradient(from 90deg, #ff6b35, #f5c451, #a3e635, #00d1c1, #00bfff, #6366f1, #ec4899, #ff6b35)",
                }}
              >
                <input
                  type="color"
                  value={activeHex}
                  onChange={(e) => handleApplyHex(e.target.value)}
                  className="sr-only"
                  aria-label="Custom colour picker"
                />
                {isCustomActive && (
                  <Check
                    className={`h-3.5 w-3.5 stroke-[3] ${
                      isLightHexColor(activeHex) ? "text-zinc-900" : "text-white"
                    }`}
                  />
                )}
              </label>
            </div>

            {/* Compact Custom HEX Input */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleApplyHex(hexInput);
              }}
              className="mb-3.5 space-y-1.5"
            >
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={hexInput}
                  onChange={(e) => {
                    setHexInput(e.target.value);
                    if (hexError) setHexError(null);
                  }}
                  maxLength={7}
                  placeholder="#00D1C1"
                  aria-label="Custom HEX accent colour"
                  className="h-8 min-w-0 flex-1 rounded-lg border border-white/10 bg-[#191f35] px-2.5 font-mono text-xs uppercase text-white placeholder:text-zinc-500"
                />
                <button
                  type="submit"
                  className="h-8 shrink-0 rounded-lg bg-primary px-2.5 text-[11px] font-bold text-primary-foreground hover:brightness-110 transition-all"
                >
                  Apply
                </button>
              </div>
              {hexError && (
                <p role="alert" className="text-[10px] text-rose-400">
                  {hexError}
                </p>
              )}
            </form>

            {/* Menu Options */}
            <div className="space-y-2">
              <Link
                href="/discover"
                onClick={() => setOpen(false)}
                className="flex w-full items-center justify-center gap-2 rounded-xl border border-white/5 bg-white/5 py-2 text-xs font-medium text-white hover:bg-white/10 transition-colors"
              >
                <Sparkles className="h-3.5 w-3.5 text-primary" />
                What&apos;s new
              </Link>

              <Link
                href="/settings"
                onClick={() => setOpen(false)}
                className="flex w-full items-center justify-center rounded-xl border border-white/5 bg-white/5 py-2 text-xs font-medium text-white hover:bg-white/10 transition-colors"
              >
                All settings
              </Link>
            </div>

            <div className="mt-3 text-center">
              <button
                type="button"
                data-testid="start-app-tour-button"
                onClick={handleStartTour}
                className="inline-flex items-center gap-1.5 text-[11px] font-medium text-zinc-400 hover:text-primary transition-colors"
              >
                <Compass className="h-3.5 w-3.5" aria-hidden="true" />
                Take the app tour
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
