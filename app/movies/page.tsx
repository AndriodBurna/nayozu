import type { Metadata } from "next";
import MediaBrowser from "@/components/media-browser";

export const metadata: Metadata = {
  title: "Anime Movies | Nayozu",
  description:
    "Discover, track, rate, and discuss feature-length anime films by popularity, genre, and release year on Nayozu.",
};

export default function MoviesPage() {
  return <MediaBrowser mediaType="anime" mode="movies" />;
}
