import { NextRequest, NextResponse } from "next/server";
import {
  enforceIpRateLimit,
  formatRateLimitError,
} from "@/lib/security/rateLimit";
import {
  getConfiguredAiProvider,
  groundAiResultsToCatalog,
  sanitizeAiSearchCriteria,
  type ConfiguredAiProvider,
} from "@/lib/search/discovery";
import { queryRealCatalogByCriteria } from "@/lib/search/serverCatalogSearch";

interface ParsedAiJson {
  mediaType?: string;
  genres?: string[];
  keywords?: string[];
  candidateTitles?: string[];
  maxEpisodes?: number | null;
  minScore?: number | null;
  summary?: string;
  reasons?: Array<{ title?: string; reason?: string }>;
}

function extractJsonObject(rawText: string): ParsedAiJson | null {
  const cleaned = rawText
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as ParsedAiJson;
  } catch {
    return null;
  }
}

async function callConfiguredTextAi(
  provider: Exclude<ConfiguredAiProvider, null>,
  prompt: string
): Promise<ParsedAiJson | null> {
  const systemInstruction =
    "You translate an anime/manga/movie discovery request into compact JSON search criteria. " +
    "Return ONLY valid JSON with keys: mediaType ('all'|'anime'|'movies'|'manga'), genres (array of up to 3 AniList genre names), " +
    "keywords (array of up to 4 English plot/theme keywords), candidateTitles (array of up to 6 well-known anime/manga/film titles that genuinely fit), " +
    "maxEpisodes (number or null, e.g. 13 for short weekend anime), minScore (number 0-100 or null), " +
    "summary (1 short sentence explaining the criteria), reasons (array of {title, reason} explaining briefly why each candidate title matches).";

  if (provider === "gemini") {
    const apiKey = (process.env.GEMINI_API_KEY || "").trim();
    const model = (process.env.GEMINI_MODEL || "gemini-2.0-flash").trim();
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [{ text: `${systemInstruction}\n\nUser request: ${prompt}` }],
            },
          ],
          generationConfig: {
            temperature: 0.3,
            responseMimeType: "application/json",
          },
        }),
        signal: AbortSignal.timeout(12_000),
      }
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = json?.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
    return extractJsonObject(text);
  }

  const apiKey = (process.env.OPENAI_API_KEY || "").trim();
  const model = (process.env.OPENAI_MODEL || "gpt-4o-mini").trim();
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.3,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemInstruction },
        { role: "user", content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) return null;
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = json?.choices?.[0]?.message?.content ?? "";
  return extractJsonObject(text);
}

export async function POST(request: NextRequest) {
  const rate = await enforceIpRateLimit({
    action: "api_search",
    headers: request.headers,
  });
  if (!rate.allowed) {
    return NextResponse.json(
      {
        success: false,
        error: formatRateLimitError(rate.retryAfterSeconds, "AI search requests"),
      },
      { status: 429 }
    );
  }

  let body: { prompt?: unknown };
  try {
    body = (await request.json()) as { prompt?: unknown };
  } catch {
    return NextResponse.json(
      { success: false, error: "Invalid request payload." },
      { status: 400 }
    );
  }

  const cleanPrompt =
    typeof body.prompt === "string"
      ? body.prompt.replace(/[\x00-\x1f\x7f]/g, " ").trim()
      : "";

  if (cleanPrompt.length < 3 || cleanPrompt.length > 400) {
    return NextResponse.json(
      {
        success: false,
        error: "Please enter a discovery request between 3 and 400 characters.",
      },
      { status: 400 }
    );
  }

  const provider = getConfiguredAiProvider();
  if (!provider) {
    return NextResponse.json(
      {
        success: false,
        configured: false,
        provider: null,
        error:
          "AI Discovery is currently unavailable because no server-side AI provider key (GEMINI_API_KEY or OPENAI_API_KEY) is configured. Use Text Search to search the full Nayozu catalog directly.",
      },
      { status: 503 }
    );
  }

  try {
    const parsed = await callConfiguredTextAi(provider, cleanPrompt);
    if (!parsed) {
      return NextResponse.json(
        {
          success: false,
          configured: true,
          provider,
          error:
            "The configured AI discovery provider did not return usable search criteria. Please try again or use Text Search.",
        },
        { status: 502 }
      );
    }

    const criteria = sanitizeAiSearchCriteria(parsed);
    const catalogItems = await queryRealCatalogByCriteria(criteria, 12);
    const fallbackReason =
      criteria.summary ||
      "Matched real Nayozu catalog metadata for your discovery criteria.";

    const grounded = groundAiResultsToCatalog(
      catalogItems,
      Array.isArray(parsed.reasons) ? parsed.reasons : [],
      fallbackReason
    );

    return NextResponse.json({
      success: true,
      configured: true,
      provider,
      summary: criteria.summary,
      criteria: {
        mediaType: criteria.mediaType,
        genres: criteria.genres,
        keywords: criteria.keywords,
        maxEpisodes: criteria.maxEpisodes,
      },
      results: grounded,
    });
  } catch {
    return NextResponse.json(
      {
        success: false,
        configured: true,
        provider,
        error:
          "AI Discovery encountered an upstream timeout. Please try again or switch to Text Search.",
      },
      { status: 502 }
    );
  }
}
