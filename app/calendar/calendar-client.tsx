"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import Link from "next/link";
import Image from "next/image";
import {
  AlertCircle,
  Calendar as CalendarIcon,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Globe,
  LayoutGrid,
  List,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  Star,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  addDaysIso,
  buildScheduleWindowDays,
  buildWindowFetchRangeUnix,
  CALENDAR_MAX_OFFSET_DAYS,
  canWatchScheduledEpisode,
  clampDateIso,
  classifyScheduleDay,
  formatDayHeader,
  formatRelativeAiring,
  formatReleaseDateShort,
  formatReleaseTime,
  getCalendarEpisodeWatchUrl,
  groupAndSortScheduleByDay,
  isValidIsoDate,
  toDateKeyInTz,
  type CalendarScheduleItem,
} from "@/lib/calendar/scheduleUtils";
import {
  fetchCalendarWeekAction,
  type CalendarWeekResult,
} from "./actions";

interface CalendarClientProps {
  initialWindowStartIso: string; // YYYY-MM-DD (rolling 7-day window start)
  initialSelectedDateIso: string; // YYYY-MM-DD
  initialData: CalendarWeekResult;
}

export default function CalendarClient({
  initialWindowStartIso,
  initialSelectedDateIso,
  initialData,
}: CalendarClientProps) {
  // View & Date State
  const [viewMode, setViewMode] = useState<"weekly" | "daily">("weekly");
  const [windowStartIso, setWindowStartIso] = useState(initialWindowStartIso);
  const [selectedDateIso, setSelectedDateIso] = useState(initialSelectedDateIso);

  // Timezone State (detect user's local IANA timezone on mount; allow switching to JST or UTC)
  const [detectedTz, setDetectedTz] = useState<string>("UTC");
  const [tzMode, setTzMode] = useState<"local" | "Asia/Tokyo" | "UTC">("local");
  const [nowSeconds, setNowSeconds] = useState<number>(() =>
    Math.floor(Date.now() / 1000)
  );

  // Schedule Data State
  const [scheduleData, setScheduleData] = useState<CalendarWeekResult>(initialData);
  const [isPending, startTransition] = useTransition();
  const initializedLocalTzRef = useRef(false);

  // Filter State
  const [searchQuery, setSearchQuery] = useState("");
  const [airingFilter, setAiringFilter] = useState<"all" | "upcoming" | "aired">(
    "all"
  );
  const [catalogOnly, setCatalogOnly] = useState(false);

  const activeTimeZone =
    tzMode === "local"
      ? detectedTz
      : tzMode === "Asia/Tokyo"
        ? "Asia/Tokyo"
        : "UTC";

  // Always compute Today dynamically in the active timezone (eliminates off-by-one-day UTC drift)
  const activeTodayIso = useMemo(
    () => toDateKeyInTz(new Date(nowSeconds * 1000), activeTimeZone),
    [nowSeconds, activeTimeZone]
  );

  const localTodayIso = useMemo(
    () => toDateKeyInTz(new Date(nowSeconds * 1000), detectedTz),
    [nowSeconds, detectedTz]
  );

  const localTodayInfo = useMemo(
    () => formatDayHeader(localTodayIso),
    [localTodayIso]
  );

  const minDateIso = useMemo(
    () => addDaysIso(activeTodayIso, -CALENDAR_MAX_OFFSET_DAYS),
    [activeTodayIso]
  );
  const maxDateIso = useMemo(
    () => addDaysIso(activeTodayIso, CALENDAR_MAX_OFFSET_DAYS),
    [activeTodayIso]
  );

  // Fetch a 7-day window starting from `targetStartIso`
  const loadWindow = useCallback((targetStartIso: string) => {
    const { startUnix, endUnix } = buildWindowFetchRangeUnix(targetStartIso, 7);
    startTransition(async () => {
      try {
        const res = await fetchCalendarWeekAction({ startUnix, endUnix });
        setScheduleData(res);
      } catch {
        setScheduleData((prev) => ({
          ...prev,
          error:
            "Unable to load the anime release schedule right now. Please try again.",
        }));
      }
    });
  }, []);

  // Reconcile detected browser local timezone on mount & keep countdown timer fresh every minute
  useEffect(() => {
    try {
      const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (localTz) {
        setDetectedTz(localTz);
        if (!initializedLocalTzRef.current) {
          initializedLocalTzRef.current = true;
          const computedLocalToday = toDateKeyInTz(new Date(), localTz);
          if (computedLocalToday !== initialSelectedDateIso) {
            setSelectedDateIso(computedLocalToday);
            setWindowStartIso(computedLocalToday);
            // If local today is ahead of UTC today, refresh so day 7 of the rolling window is populated
            if (computedLocalToday > initialWindowStartIso) {
              loadWindow(computedLocalToday);
            }
          }
        }
      }
    } catch {
      // Retain UTC fallback if Intl timezone resolution is unavailable
    }

    const timer = setInterval(() => {
      setNowSeconds(Math.floor(Date.now() / 1000));
    }, 60_000);
    return () => clearInterval(timer);
  }, [initialSelectedDateIso, initialWindowStartIso, loadWindow]);

  // 7-day sequence for the active window
  const windowDays = useMemo(
    () => buildScheduleWindowDays(windowStartIso, 7),
    [windowStartIso]
  );

  const windowDayIsos = useMemo(
    () => windowDays.map((d) => d.iso),
    [windowDays]
  );

  const windowEndIso = windowDays[windowDays.length - 1]?.iso ?? windowStartIso;

  const handleSelectDate = (rawIso: string) => {
    if (!isValidIsoDate(rawIso)) return;
    const clampedIso = clampDateIso(rawIso, activeTodayIso);
    setSelectedDateIso(clampedIso);

    // If the selected date lies outside the currently loaded 7-day window, shift and fetch
    if (clampedIso < windowStartIso || clampedIso > windowEndIso) {
      setWindowStartIso(clampedIso);
      loadWindow(clampedIso);
    }
  };

  const handleStepWindow = (deltaDays: number) => {
    const nextStart = clampDateIso(
      addDaysIso(windowStartIso, deltaDays),
      activeTodayIso
    );
    const nextSelected = clampDateIso(
      addDaysIso(selectedDateIso, deltaDays),
      activeTodayIso
    );
    setWindowStartIso(nextStart);
    setSelectedDateIso(nextSelected);
    loadWindow(nextStart);
  };

  const handleStepDay = (deltaDays: number) => {
    const nextDate = clampDateIso(
      addDaysIso(selectedDateIso, deltaDays),
      activeTodayIso
    );
    handleSelectDate(nextDate);
  };

  const handleJumpToday = () => {
    const freshNow = Math.floor(Date.now() / 1000);
    setNowSeconds(freshNow);
    const currentToday = toDateKeyInTz(new Date(freshNow * 1000), activeTimeZone);
    setSelectedDateIso(currentToday);
    if (windowStartIso !== currentToday) {
      setWindowStartIso(currentToday);
      loadWindow(currentToday);
    }
  };

  // Filter items safely before grouping
  const filteredItems = useMemo(() => {
    return scheduleData.items.filter((item) => {
      if (catalogOnly && !item.inCatalog) return false;
      if (airingFilter === "upcoming" && item.airingAt <= nowSeconds) return false;
      if (airingFilter === "aired" && item.airingAt > nowSeconds) return false;
      if (searchQuery.trim()) {
        const q = searchQuery.trim().toLowerCase();
        const matchTitle =
          item.title.toLowerCase().includes(q) ||
          item.titleRomaji.toLowerCase().includes(q);
        const matchGenre = item.genres.some((g) => g.toLowerCase().includes(q));
        if (!matchTitle && !matchGenre) return false;
      }
      return true;
    });
  }, [scheduleData.items, catalogOnly, airingFilter, nowSeconds, searchQuery]);

  // Group strictly by displayed local date in `activeTimeZone` and sort chronologically
  const itemsByDay = useMemo(
    () => groupAndSortScheduleByDay(filteredItems, windowDayIsos, activeTimeZone),
    [filteredItems, windowDayIsos, activeTimeZone]
  );

  // Compute Today vs Upcoming counts across the displayed 7-day window
  const { totalWindowEpisodes, todayEpisodeCount, upcomingAfterTodayCount } =
    useMemo(() => {
      let total = 0;
      let todayCount = 0;
      let upcomingCount = 0;
      for (const [dayIso, list] of itemsByDay) {
        total += list.length;
        if (dayIso === activeTodayIso) {
          todayCount += list.length;
        } else if (dayIso > activeTodayIso) {
          upcomingCount += list.length;
        }
      }
      return {
        totalWindowEpisodes: total,
        todayEpisodeCount: todayCount,
        upcomingAfterTodayCount: upcomingCount,
      };
    }, [itemsByDay, activeTodayIso]);

  const selectedDayItems = itemsByDay.get(selectedDateIso) ?? [];
  const selectedDayInfo = formatDayHeader(selectedDateIso);
  const selectedDayClass = classifyScheduleDay(selectedDateIso, activeTodayIso);

  const windowRangeLabel = `${windowDays[0]?.monthDay ?? ""} – ${
    windowDays[windowDays.length - 1]?.monthDay ?? ""
  }, ${windowStartIso.slice(0, 4)}`;

  const hasActiveFilters = Boolean(
    searchQuery.trim() || airingFilter !== "all" || catalogOnly
  );

  const resetFilters = () => {
    setSearchQuery("");
    setAiringFilter("all");
    setCatalogOnly(false);
  };

  return (
    <div className="mx-auto w-full max-w-6xl space-y-7 pb-14">
      {/* ================================================================== */}
      {/* HEADER — ANIME RELEASE CALENDAR & LOCAL TIMEZONE SUMMARY           */}
      {/* ================================================================== */}
      <section
        aria-label="Anime Release Calendar overview"
        className="relative overflow-hidden rounded-3xl border border-border bg-card px-6 py-6 shadow-xl sm:px-8 sm:py-8"
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-primary/50 to-transparent"
        />

        <div className="relative z-10 flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
          <div className="space-y-3 max-w-2xl">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-primary/15 px-3 py-1 text-xs font-semibold text-primary">
                <CalendarIcon className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Today: {localTodayInfo.fullLabel}</span>
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background/70 px-3 py-1 text-xs font-medium text-muted-foreground">
                <Globe className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                <span>
                  Timezone:{" "}
                  <strong className="text-foreground">{activeTimeZone}</strong>
                </span>
              </span>
            </div>

            <h1 className="text-2xl font-extrabold tracking-tight text-foreground sm:text-3xl lg:text-4xl">
              Anime Release Calendar
            </h1>
            <p className="text-xs sm:text-sm leading-relaxed text-muted-foreground">
              See which anime episodes are airing today and across the next 7 days,
              converted accurately to your local timezone. Click any title to view
              full details or watch already-aired episodes where available.
            </p>

            {/* Quick Summary Counts (Airing Today vs Upcoming Next Days) */}
            {scheduleData.providerMode === "anilist_live" && !scheduleData.error && (
              <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 pt-1 text-xs text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="h-2 w-2 rounded-full bg-primary"
                    aria-hidden="true"
                  />
                  <strong className="text-foreground">{todayEpisodeCount}</strong>{" "}
                  airing today
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="h-2 w-2 rounded-full bg-emerald-400"
                    aria-hidden="true"
                  />
                  <strong className="text-foreground">
                    {upcomingAfterTodayCount}
                  </strong>{" "}
                  upcoming in this 7-day window
                </span>
              </div>
            )}
          </div>

          {/* View Mode & Timezone Switcher */}
          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <div
              role="group"
              aria-label="Schedule view mode"
              className="inline-flex rounded-xl border border-border bg-background p-1"
            >
              <button
                type="button"
                aria-pressed={viewMode === "weekly"}
                onClick={() => setViewMode("weekly")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  viewMode === "weekly"
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />
                <span>7-Day Schedule</span>
              </button>
              <button
                type="button"
                aria-pressed={viewMode === "daily"}
                onClick={() => setViewMode("daily")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  viewMode === "daily"
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <List className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Day View</span>
              </button>
            </div>

            <select
              aria-label="Select display timezone"
              value={tzMode}
              onChange={(e) =>
                setTzMode(
                  e.target.value === "Asia/Tokyo"
                    ? "Asia/Tokyo"
                    : e.target.value === "UTC"
                      ? "UTC"
                      : "local"
                )
              }
              className="h-9 rounded-xl border border-border bg-background px-3 text-xs font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <option value="local">Local Time ({detectedTz})</option>
              <option value="Asia/Tokyo">Japan Time (Asia/Tokyo · JST)</option>
              <option value="UTC">Coordinated Universal Time (UTC)</option>
            </select>
          </div>
        </div>
      </section>

      {/* ================================================================== */}
      {/* DATE NAVIGATION & FILTER CONTROLS BAR                              */}
      {/* ================================================================== */}
      <div className="flex flex-col gap-4 rounded-2xl border border-border bg-card p-4 lg:flex-row lg:items-center lg:justify-between">
        {/* Date Navigation: Prev/Next Day or 7 Days, Today Shortcut, Date Picker */}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={
              isPending ||
              (viewMode === "weekly"
                ? windowStartIso <= minDateIso
                : selectedDateIso <= minDateIso)
            }
            onClick={() =>
              viewMode === "weekly" ? handleStepWindow(-7) : handleStepDay(-1)
            }
            aria-label={viewMode === "weekly" ? "Previous 7 days" : "Previous day"}
            className="h-9 px-3 text-xs"
          >
            <ChevronLeft className="h-4 w-4 mr-1" aria-hidden="true" />
            <span>{viewMode === "weekly" ? "Prev 7 Days" : "Prev Day"}</span>
          </Button>

          <Button
            type="button"
            variant={
              selectedDateIso === activeTodayIso &&
              windowStartIso === activeTodayIso
                ? "default"
                : "outline"
            }
            size="sm"
            disabled={isPending}
            onClick={handleJumpToday}
            className="h-9 px-3.5 text-xs font-semibold"
          >
            Today
          </Button>

          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={
              isPending ||
              (viewMode === "weekly"
                ? windowStartIso >= maxDateIso
                : selectedDateIso >= maxDateIso)
            }
            onClick={() =>
              viewMode === "weekly" ? handleStepWindow(7) : handleStepDay(1)
            }
            aria-label={viewMode === "weekly" ? "Next 7 days" : "Next day"}
            className="h-9 px-3 text-xs"
          >
            <span>{viewMode === "weekly" ? "Next 7 Days" : "Next Day"}</span>
            <ChevronRight className="h-4 w-4 ml-1" aria-hidden="true" />
          </Button>

          <input
            type="date"
            aria-label="Select schedule date"
            min={minDateIso}
            max={maxDateIso}
            value={selectedDateIso}
            onChange={(e) => {
              if (e.target.value) handleSelectDate(e.target.value);
            }}
            className="h-9 rounded-lg border border-input bg-background px-2.5 text-xs text-foreground"
          />

          <span className="text-xs font-semibold text-foreground pl-1">
            {viewMode === "weekly" ? windowRangeLabel : selectedDayInfo.fullLabel}
          </span>
        </div>

        {/* Search & Filters */}
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative w-full sm:w-52">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              type="search"
              aria-label="Filter releases by title or genre"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter title or genre..."
              className="h-9 pl-8 text-xs"
            />
          </div>

          <select
            aria-label="Filter by airing status"
            value={airingFilter}
            onChange={(e) =>
              setAiringFilter(
                e.target.value === "upcoming"
                  ? "upcoming"
                  : e.target.value === "aired"
                    ? "aired"
                    : "all"
              )
            }
            className="h-9 rounded-lg border border-input bg-background px-2.5 text-xs text-foreground"
          >
            <option value="all">All (Upcoming &amp; Aired)</option>
            <option value="upcoming">Upcoming Only</option>
            <option value="aired">Already Aired</option>
          </select>

          <button
            type="button"
            aria-pressed={catalogOnly}
            onClick={() => setCatalogOnly((prev) => !prev)}
            className={`h-9 rounded-lg border px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              catalogOnly
                ? "border-primary bg-primary/15 text-primary"
                : "border-border bg-background text-muted-foreground hover:text-foreground"
            }`}
          >
            {catalogOnly ? "✓ Catalog Only" : "All Simulcasts"}
          </button>
        </div>
      </div>

      {/* ================================================================== */}
      {/* 7-DAY INTERACTIVE STRIP (RESPONSIVE ON MOBILE WITHOUT OVERFLOW)    */}
      {/* ================================================================== */}
      <nav
        aria-label="7-day schedule date selector"
        className="grid grid-cols-7 gap-1.5 sm:gap-2.5"
      >
        {windowDays.map((day) => {
          const count = itemsByDay.get(day.iso)?.length ?? 0;
          const isToday = day.iso === activeTodayIso;
          const isSelected = day.iso === selectedDateIso;

          return (
            <button
              key={day.iso}
              type="button"
              onClick={() => {
                setSelectedDateIso(day.iso);
                if (viewMode === "weekly") {
                  setViewMode("daily");
                }
              }}
              aria-current={isSelected ? "date" : undefined}
              aria-label={`${day.fullLabel}${isToday ? " (Today)" : ""}, ${count} ${count === 1 ? "episode" : "episodes"}`}
              className={`flex flex-col items-center sm:items-start justify-between rounded-xl border px-1.5 py-2.5 sm:p-3 text-center sm:text-left transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                isSelected && viewMode === "daily"
                  ? "border-primary bg-primary/15 shadow-sm"
                  : isToday
                    ? "border-primary/60 bg-primary/10"
                    : "border-border bg-card hover:border-primary/45"
              }`}
            >
              <div className="flex w-full items-center justify-center sm:justify-between gap-1">
                <span className="text-[10px] sm:text-xs font-bold uppercase tracking-wider text-muted-foreground">
                  {day.weekdayShort}
                </span>
                {isToday && (
                  <span className="hidden sm:inline-flex rounded bg-primary px-1.5 py-0.5 text-[9px] font-bold uppercase text-primary-foreground">
                    Today
                  </span>
                )}
              </div>

              <div className="mt-1 flex flex-col sm:flex-row sm:items-baseline sm:gap-1">
                <span className="text-sm sm:text-base font-bold text-foreground">
                  {day.dayNumber}
                </span>
                <span className="text-[10px] sm:text-xs text-muted-foreground">
                  {day.monthShort}
                </span>
              </div>

              <span
                className={`mt-1.5 text-[10px] sm:text-[11px] font-medium ${
                  isToday ? "text-primary" : "text-muted-foreground"
                }`}
              >
                <span className="sm:hidden">{count}</span>
                <span className="hidden sm:inline">
                  {count} {count === 1 ? "ep" : "eps"}
                </span>
              </span>
            </button>
          );
        })}
      </nav>

      {/* ================================================================== */}
      {/* PROVIDER LIMITATION / FALLBACK NOTICE                              */}
      {/* ================================================================== */}
      {scheduleData.limitationNotice && (
        <div
          role="status"
          className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle
              className="h-4 w-4 text-amber-400 shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <span>{scheduleData.limitationNotice}</span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => loadWindow(windowStartIso)}
            className="shrink-0 h-8 text-xs"
          >
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            <span>Retry Live Schedule</span>
          </Button>
        </div>
      )}

      {/* ================================================================== */}
      {/* MAIN CONTENT: ERROR / SKELETON LOADING / FALLBACK / SCHEDULE       */}
      {/* ================================================================== */}
      {scheduleData.error ? (
        <div
          role="alert"
          className="rounded-2xl border border-destructive/40 bg-destructive/10 p-8 text-center space-y-3"
        >
          <AlertCircle
            className="mx-auto h-9 w-9 text-destructive"
            aria-hidden="true"
          />
          <p className="text-sm font-medium text-foreground">
            {scheduleData.error}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => loadWindow(windowStartIso)}
          >
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            <span>Retry</span>
          </Button>
        </div>
      ) : isPending ? (
        <div
          role="status"
          aria-live="polite"
          aria-label={`Loading episode release schedule for ${windowRangeLabel}`}
          className="space-y-4 animate-pulse"
        >
          <div className="h-6 w-56 rounded-md bg-secondary" />
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div
                key={idx}
                className="flex gap-3.5 rounded-2xl border border-border bg-card p-3.5"
              >
                <div className="h-28 w-20 shrink-0 rounded-xl bg-secondary" />
                <div className="flex-1 space-y-2.5 py-1">
                  <div className="flex justify-between gap-2">
                    <div className="h-5 w-24 rounded-md bg-secondary" />
                    <div className="h-5 w-14 rounded-md bg-secondary" />
                  </div>
                  <div className="h-4 w-3/4 rounded bg-secondary" />
                  <div className="h-3 w-1/2 rounded bg-secondary/70" />
                  <div className="h-3 w-2/3 rounded bg-secondary/70 pt-2" />
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : scheduleData.providerMode === "catalog_fallback" ? (
        /* Honest Offline Catalog Releasing Fallback */
        <section
          aria-label="Currently airing series from local catalog"
          className="space-y-4"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-bold text-foreground">
              Currently Airing Series (Local Catalog)
            </h2>
            <span className="text-xs text-muted-foreground">
              {scheduleData.fallbackItems.length} series
            </span>
          </div>

          {scheduleData.fallbackItems.length === 0 ? (
            <div className="rounded-2xl border border-border bg-card py-14 text-center text-sm text-muted-foreground">
              No currently releasing anime found in the local catalog.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {scheduleData.fallbackItems.map((item) => (
                <Link
                  key={item.externalId}
                  href={`/anime/${item.slug}`}
                  className="group flex gap-3.5 rounded-2xl border border-border bg-card p-3.5 transition-all hover:border-primary/50"
                >
                  <div className="relative h-24 w-16 shrink-0 overflow-hidden rounded-xl bg-secondary">
                    {item.coverImage ? (
                      <Image
                        src={item.coverImage}
                        alt={item.title}
                        fill
                        sizes="64px"
                        className="object-cover"
                      />
                    ) : null}
                  </div>
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <Badge
                      variant="outline"
                      className="text-[10px] border-emerald-500/30 text-emerald-400"
                    >
                      Currently Releasing
                    </Badge>
                    <h3 className="truncate text-sm font-bold text-foreground group-hover:text-primary transition-colors">
                      {item.title}
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      {[item.format, item.season, item.year]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                    <p className="text-[11px] text-muted-foreground/80">
                      Exact broadcast time unavailable offline
                    </p>
                  </div>
                </Link>
              ))}
            </div>
          )}
        </section>
      ) : viewMode === "daily" ? (
        /* ============================================================== */
        /* FOCUSED DAY SCHEDULE VIEW                                      */
        /* ============================================================== */
        <section aria-label={`Schedule for ${selectedDayInfo.fullLabel}`} className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-xl font-bold text-foreground">
                {selectedDayInfo.fullLabel}
              </h2>
              {selectedDayClass === "today" ? (
                <Badge className="bg-primary text-primary-foreground">
                  Airing Today
                </Badge>
              ) : selectedDayClass === "upcoming" ? (
                <Badge
                  variant="outline"
                  className="border-primary/40 text-primary"
                >
                  Upcoming
                </Badge>
              ) : (
                <Badge variant="secondary">Earlier</Badge>
              )}
            </div>
            <span className="text-xs text-muted-foreground">
              {selectedDayItems.length}{" "}
              {selectedDayItems.length === 1 ? "episode" : "episodes"} scheduled (
              {activeTimeZone})
            </span>
          </div>

          {selectedDayItems.length === 0 ? (
            <div className="rounded-2xl border border-border bg-card/70 py-14 px-4 text-center space-y-3">
              <CalendarIcon
                className="mx-auto h-8 w-8 text-muted-foreground"
                aria-hidden="true"
              />
              <p className="text-sm font-medium text-foreground">
                No anime episodes scheduled for {selectedDayInfo.fullLabel}
                {hasActiveFilters ? " matching your current filters" : ""}.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {hasActiveFilters && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={resetFilters}
                  >
                    Clear Filters
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  onClick={() => setViewMode("weekly")}
                  className="bg-primary text-primary-foreground"
                >
                  View 7-Day Schedule
                </Button>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
              {selectedDayItems.map((item) => (
                <ScheduleEpisodeCard
                  key={item.id}
                  item={item}
                  timeZone={activeTimeZone}
                  nowSeconds={nowSeconds}
                  isTodayGroup={selectedDayClass === "today"}
                />
              ))}
            </div>
          )}
        </section>
      ) : (
        /* ============================================================== */
        /* 7-DAY UPCOMING SCHEDULE VIEW                                   */
        /* ================================================================== */
        <div className="space-y-9">
          {totalWindowEpisodes === 0 ? (
            <div className="rounded-2xl border border-border bg-card/70 py-14 px-4 text-center space-y-3">
              <CalendarIcon
                className="mx-auto h-8 w-8 text-muted-foreground"
                aria-hidden="true"
              />
              <p className="text-sm font-medium text-foreground">
                No scheduled episodes found for {windowRangeLabel}
                {hasActiveFilters ? " matching your current filters" : ""}.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {hasActiveFilters && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={resetFilters}
                  >
                    Reset Filters
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  onClick={handleJumpToday}
                  className="bg-primary text-primary-foreground"
                >
                  Jump to Today
                </Button>
              </div>
            </div>
          ) : (
            windowDays.map((day) => {
              const dayItems = itemsByDay.get(day.iso) ?? [];
              const dayClass = classifyScheduleDay(day.iso, activeTodayIso);

              return (
                <section
                  key={day.iso}
                  aria-label={day.fullLabel}
                  className="space-y-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <h2 className="text-lg font-bold text-foreground">
                        {day.weekdayLong}
                      </h2>
                      <span className="text-xs font-medium text-muted-foreground">
                        {day.monthDay}
                      </span>
                      {dayClass === "today" ? (
                        <Badge className="bg-primary text-primary-foreground text-[10px]">
                          Airing Today
                        </Badge>
                      ) : dayClass === "upcoming" ? (
                        <Badge
                          variant="outline"
                          className="border-primary/35 text-primary text-[10px]"
                        >
                          Upcoming
                        </Badge>
                      ) : (
                        <Badge variant="secondary" className="text-[10px]">
                          Earlier
                        </Badge>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        setSelectedDateIso(day.iso);
                        setViewMode("daily");
                      }}
                      className="text-xs font-semibold text-muted-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
                    >
                      {dayItems.length}{" "}
                      {dayItems.length === 1 ? "episode" : "episodes"} · Focus Day →
                    </button>
                  </div>

                  {dayItems.length === 0 ? (
                    <p className="rounded-xl border border-border/70 bg-card/50 px-4 py-4 text-xs text-muted-foreground">
                      No episodes scheduled on {day.weekdayLong}
                      {hasActiveFilters ? " matching your filters" : ""}.
                    </p>
                  ) : (
                    <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3">
                      {dayItems.map((item) => (
                        <ScheduleEpisodeCard
                          key={item.id}
                          item={item}
                          timeZone={activeTimeZone}
                          nowSeconds={nowSeconds}
                          isTodayGroup={dayClass === "today"}
                        />
                      ))}
                    </div>
                  )}
                </section>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

function ScheduleEpisodeCard({
  item,
  timeZone,
  nowSeconds,
  isTodayGroup,
}: {
  item: CalendarScheduleItem;
  timeZone: string;
  nowSeconds: number;
  isTodayGroup: boolean;
}) {
  const [imgFailed, setImgFailed] = useState(false);
  const timeStr = formatReleaseTime(item.airingAt, timeZone) ?? "Time TBA";
  const dateStr = formatReleaseDateShort(item.airingAt, timeZone);
  const relative = formatRelativeAiring(item.airingAt, nowSeconds);
  const scoreFormatted =
    item.averageScore && item.averageScore > 0
      ? (item.averageScore / 10).toFixed(1)
      : null;

  const detailHref = `/anime/${item.slug}`;
  const canWatch = canWatchScheduledEpisode(item, nowSeconds);
  const watchHref = canWatch ? getCalendarEpisodeWatchUrl(item) : null;

  return (
    <article
      className={`group flex gap-3.5 rounded-2xl border bg-card p-3.5 transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/50 hover:shadow-lg ${
        isTodayGroup ? "border-primary/30" : "border-border"
      }`}
    >
      {/* Artwork Poster -> Anime Detail Page */}
      <Link
        href={detailHref}
        aria-label={`View ${item.title} details`}
        className="relative h-28 w-20 shrink-0 overflow-hidden rounded-xl border border-border/80 bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {item.coverImage && !imgFailed ? (
          <Image
            src={item.coverImage}
            alt={item.title}
            fill
            sizes="80px"
            className="object-cover transition-transform duration-300 group-hover:scale-105"
            onError={() => setImgFailed(true)}
          />
        ) : (
          <div className="flex h-full items-center justify-center px-1 text-center text-[10px] text-muted-foreground">
            No Image
          </div>
        )}
      </Link>

      {/* Episode & Release Metadata */}
      <div className="flex min-w-0 flex-1 flex-col justify-between">
        <div className="space-y-1.5">
          {/* Top Row: Localized Release Time + Episode Number */}
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="inline-flex items-center gap-1 rounded-md bg-primary/15 px-2 py-0.5 text-[11px] font-bold text-primary">
              <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{timeStr}</span>
            </span>

            <span className="rounded-md bg-secondary px-2 py-0.5 text-[11px] font-semibold text-foreground">
              Ep {item.episode}
              {item.totalEpisodes ? ` / ${item.totalEpisodes}` : ""}
            </span>
          </div>

          {/* Anime Title -> Detail Page */}
          <h3 className="line-clamp-1 text-sm font-bold text-foreground">
            <Link
              href={detailHref}
              className="transition-colors hover:text-primary focus-visible:outline-none focus-visible:underline"
            >
              {item.title}
            </Link>
          </h3>

          {/* Episode Title (ONLY if provided by upstream metadata — never fabricated) */}
          {item.episodeTitle && (
            <p className="line-clamp-1 text-xs text-muted-foreground">
              {item.episodeTitle}
            </p>
          )}

          {/* Date, Format, Score */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
            {dateStr && <span>{dateStr}</span>}
            {item.format && (
              <span>
                • {item.format === "TV_SHORT" ? "TV Short" : item.format}
              </span>
            )}
            {scoreFormatted && (
              <span className="inline-flex items-center gap-0.5 font-semibold text-amber-400">
                •{" "}
                <Star
                  className="h-3 w-3 fill-amber-400 stroke-none"
                  aria-hidden="true"
                />{" "}
                {scoreFormatted}
              </span>
            )}
          </div>
        </div>

        {/* Bottom Status & Action Row */}
        <div className="flex items-center justify-between gap-2 pt-2 border-t border-border/60">
          <span
            className={`inline-flex items-center gap-1 text-[11px] font-medium ${
              relative.aired
                ? "text-emerald-400"
                : relative.status === "airing_soon"
                  ? "text-primary"
                  : "text-amber-300"
            }`}
          >
            {relative.aired ? (
              <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
            ) : (
              <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
            )}
            <span>{relative.label}</span>
          </span>

          {canWatch && watchHref ? (
            <Link
              href={watchHref}
              className="inline-flex items-center gap-1 rounded-lg bg-primary px-2.5 py-1 text-[11px] font-bold text-primary-foreground transition-all hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Play className="h-3 w-3 fill-current" aria-hidden="true" />
              <span>Watch Ep {item.episode}</span>
            </Link>
          ) : (
            <Link
              href={detailHref}
              className="inline-flex items-center gap-1 text-[11px] font-semibold text-muted-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:underline"
            >
              <span>Details →</span>
            </Link>
          )}
        </div>
      </div>
    </article>
  );
}
