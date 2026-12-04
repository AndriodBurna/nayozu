"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { NAV_BOTTOM } from "@/lib/nav";
import { useShell } from "@/components/shell-context";

export default function BottomNav() {
  const pathname = usePathname() ?? "";
  const { immersiveMode } = useShell();

  return (
    <nav
      aria-label="Primary"
      data-immersive-hidden={immersiveMode ? "true" : undefined}
      style={immersiveMode ? { display: "none" } : undefined}
      className="fixed inset-x-0 bottom-0 z-40 flex border-t bg-background/95 pb-[env(safe-area-inset-bottom)] backdrop-blur md:hidden"
    >
      {NAV_BOTTOM.map((item) => {
        const active =
          item.href === "/"
            ? pathname === "/"
            : pathname === item.href || pathname.startsWith(`${item.href}/`);
        const Icon = item.icon;
        const tourId =
          item.href === "/anime"
            ? "mobile-nav-anime"
            : item.href === "/movies"
            ? "mobile-nav-movies"
            : undefined;
        return (
          <Link
            key={item.href}
            href={item.href}
            data-tour={tourId}
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex flex-1 flex-col items-center gap-1 py-2 text-xs font-medium transition-colors",
              active ? "text-primary" : "text-muted-foreground hover:text-foreground"
            )}
          >
            <Icon className="h-5 w-5" aria-hidden="true" />
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}
