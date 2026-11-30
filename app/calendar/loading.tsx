export default function CalendarLoading() {
  return (
    <div
      aria-label="Loading Anime Release Calendar"
      aria-busy="true"
      className="mx-auto w-full max-w-6xl space-y-6 pb-12 animate-pulse"
    >
      {/* Header Skeleton */}
      <div className="rounded-3xl border border-border bg-card p-6 md:p-8 space-y-4">
        <div className="flex flex-wrap gap-2">
          <div className="h-6 w-40 rounded-md bg-secondary" />
          <div className="h-6 w-48 rounded-md bg-secondary" />
        </div>
        <div className="h-9 w-72 max-w-full rounded-lg bg-secondary" />
        <div className="h-4 w-96 max-w-full rounded bg-secondary/70" />
      </div>

      {/* Controls Bar Skeleton */}
      <div className="rounded-2xl border border-border bg-card p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          <div className="h-9 w-24 rounded-lg bg-secondary" />
          <div className="h-9 w-16 rounded-lg bg-secondary" />
          <div className="h-9 w-24 rounded-lg bg-secondary" />
          <div className="h-9 w-36 rounded-lg bg-secondary" />
        </div>
        <div className="flex gap-2">
          <div className="h-9 w-48 rounded-lg bg-secondary" />
          <div className="h-9 w-32 rounded-lg bg-secondary" />
        </div>
      </div>

      {/* 7-Day Selector Strip Skeleton */}
      <div className="grid grid-cols-7 gap-1.5 sm:gap-2.5">
        {Array.from({ length: 7 }).map((_, i) => (
          <div
            key={i}
            className="h-20 sm:h-24 rounded-xl border border-border bg-card p-2.5 space-y-2"
          >
            <div className="h-3 w-8 rounded bg-secondary" />
            <div className="h-5 w-10 rounded bg-secondary" />
            <div className="hidden sm:block h-3 w-14 rounded bg-secondary/70" />
          </div>
        ))}
      </div>

      {/* Release Cards Grid Skeleton */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {Array.from({ length: 6 }).map((_, i) => (
          <div
            key={i}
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
  );
}
