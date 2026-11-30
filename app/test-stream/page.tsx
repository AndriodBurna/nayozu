import { Metadata } from "next";
import { notFound } from "next/navigation";
import { ENABLE_ANIMESDK } from "@/lib/features";
import { createClient } from "@/lib/supabase/server";
import StreamTesterClient from "./stream-tester-client";

export const metadata: Metadata = {
  title: "AnimeSDK Stream Tester — NAYOZU",
  description: "Developer testing workbench for experimental anime playback providers.",
  robots: { index: false, follow: false },
};

export default async function TestStreamPage() {
  if (!ENABLE_ANIMESDK) {
    notFound();
  }

  // Restrict developer workbench in production to authenticated admins/moderators
  if (process.env.NODE_ENV === "production") {
    try {
      const supabase = await createClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) {
        notFound();
      }
      const [{ data: roleRows }, { data: activeRestrictions }] = await Promise.all([
        supabase.from("user_roles").select("role").eq("user_id", user.id),
        supabase
          .from("user_restrictions")
          .select("restriction_type, restricted_until")
          .eq("user_id", user.id)
          .eq("status", "active"),
      ]);

      const roles = Array.isArray(roleRows) ? roleRows.map((r) => r.role) : [];
      const hasStaffRole = roles.includes("admin") || roles.includes("moderator");
      const nowMs = Date.now();
      const isSuspended = (activeRestrictions ?? []).some(
        (r) =>
          r.restriction_type !== "warning" &&
          (!r.restricted_until || new Date(r.restricted_until).getTime() > nowMs)
      );

      if (!hasStaffRole || isSuspended) {
        notFound();
      }
    } catch {
      notFound();
    }
  }

  return (
    <div className="container mx-auto px-4 py-8 max-w-6xl">
      <StreamTesterClient />
    </div>
  );
}
