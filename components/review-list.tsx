"use client";

import { useState, useEffect } from "react";
import { createClient } from "@/lib/supabase/client";
import { fetchProfileCardsByIds } from "@/lib/profiles/profileAccess";
import ReviewCard from "./review-card";

interface ReviewListProps {
  animeId: string; // external anime ID as string
}

interface ReviewListItem {
  id: string;
  user_id: string;
  anime_id: string;
  title: string | null;
  body: string;
  created_at: string;
  updated_at: string;
  profiles: {
    username: string;
    avatar_url: string | null;
  };
}

export default function ReviewList({ animeId }: ReviewListProps) {
  const [reviews, setReviews] = useState<ReviewListItem[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const fetchReviews = async () => {
      try {
        setLoading(true);
        const supabase = createClient();
        const { data, error } = await supabase
          .from("anime_reviews")
          .select(`
            id,
            user_id,
            anime_id,
            title,
            body,
            created_at,
            updated_at
          `)
          .eq("anime_id", animeId)
          .order("created_at", { ascending: false });

        if (error) throw error;
        const rows = Array.isArray(data) ? data : [];
        const cards = await fetchProfileCardsByIds(
          supabase,
          rows.map((r) => r.user_id)
        );
        const cardMap = new Map(cards.map((c) => [c.id, c]));
        setReviews(
          rows.map((r) => {
            const c = cardMap.get(r.user_id);
            return {
              ...r,
              profiles: {
                username: c?.username || `user_${String(r.user_id).slice(0, 6)}`,
                avatar_url: c?.avatar_url ?? null,
              },
            };
          })
        );
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : "Failed to load reviews");
      } finally {
        setLoading(false);
      }
    };

    fetchReviews();
  }, [animeId]);

  if (loading) {
    return <div className="flex h-[60vh] items-center justify-center">Loading...</div>;
  }

  if (error) {
    return <div className="flex h-[60vh] items-center justify-center">{error}</div>;
  }

  return (
    <div className="space-y-4">
      {reviews.length === 0 ? (
        <p className="text-center text-gray-400">No reviews yet. Be the first to write one!</p>
      ) : (
        <div className="space-y-4">
          {reviews.map((review) => (
            <ReviewCard key={review.id} review={review} />
          ))}
        </div>
      )}
    </div>
  );
}