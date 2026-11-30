import type { Metadata } from "next";
import { buildWindowFetchRangeUnix } from "@/lib/calendar/scheduleUtils";
import { fetchCalendarWeekAction } from "./actions";
import CalendarClient from "./calendar-client";

export const metadata: Metadata = {
  title: "Anime Release Calendar | Nayozu",
  description:
    "Discover what anime episodes are airing today and over the next 7 days in your local timezone on Nayozu.",
};

export default async function CalendarPage() {
  // Start the initial 7-day upcoming schedule at UTC today; fetchCalendarWeekAction pads ±14h
  // so local Today + next 6 days are already covered across all IANA timezones (UTC-12 to UTC+14).
  const todayUtcIso = new Date().toISOString().slice(0, 10);
  const { startUnix, endUnix } = buildWindowFetchRangeUnix(todayUtcIso, 7);
  const initialData = await fetchCalendarWeekAction({ startUnix, endUnix });

  return (
    <CalendarClient
      initialWindowStartIso={todayUtcIso}
      initialSelectedDateIso={todayUtcIso}
      initialData={initialData}
    />
  );
}
