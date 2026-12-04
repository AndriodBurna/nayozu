"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Search } from "lucide-react";

interface SearchBarProps {
  onSubmit?: (query: string) => void;
  placeholder?: string;
}

/**
 * Isolates `useSearchParams()` inside a zero-DOM child wrapped by `<Suspense fallback={null}>`
 * so the `<form>` itself always renders synchronously and identically on server and client
 * without ever suspending into a placeholder `<div>` during SSR streaming.
 */
function SearchBarQuerySync({
  onSyncQuery,
}: {
  onSyncQuery: (nextQuery: string) => void;
}) {
  const searchParams = useSearchParams();
  const urlQuery = searchParams.get("q") ?? "";

  useEffect(() => {
    onSyncQuery(urlQuery);
  }, [urlQuery, onSyncQuery]);

  return null;
}

export default function SearchBar({
  onSubmit,
  placeholder = "Search anime, manga, movies, or users...",
}: SearchBarProps) {
  const router = useRouter();
  const pathname = usePathname();
  const isSearchRoute = pathname === "/search";
  const [query, setQuery] = useState("");
  const prevPathnameRef = useRef<string | null>(pathname);

  const handleSyncQuery = useCallback((nextQuery: string) => {
    setQuery((prev) => (prev === nextQuery ? prev : nextQuery));
  }, []);

  useEffect(() => {
    if (prevPathnameRef.current === "/search" && pathname !== "/search") {
      setQuery("");
    }
    prevPathnameRef.current = pathname;
  }, [pathname]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (onSubmit) {
      onSubmit(trimmed);
    } else if (trimmed) {
      router.push(`/search?q=${encodeURIComponent(trimmed)}`);
    } else {
      router.push("/search");
    }
  };

  return (
    <form
      onSubmit={handleSubmit}
      role="search"
      className="relative w-full max-w-xl"
    >
      <button
        type="submit"
        aria-label="Open search"
        className="absolute left-2.5 top-1/2 -translate-y-1/2 flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 hover:text-primary transition-colors"
      >
        <Search className="h-4 w-4" aria-hidden="true" />
      </button>
      <input
        type="search"
        name="q"
        aria-label="Search Nayozu catalog"
        placeholder={placeholder}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        className="h-10 w-full rounded-xl border border-[#1f263c] bg-[#101422] pl-10 pr-4 text-sm text-white placeholder-zinc-500 transition-colors focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
      />
      {isSearchRoute ? (
        <Suspense fallback={null}>
          <SearchBarQuerySync onSyncQuery={handleSyncQuery} />
        </Suspense>
      ) : null}
    </form>
  );
}
