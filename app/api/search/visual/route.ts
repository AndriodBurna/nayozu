import { NextRequest, NextResponse } from "next/server";
import {
  enforceIpRateLimit,
  formatRateLimitError,
} from "@/lib/security/rateLimit";
import {
  getConfiguredAiProvider,
  groundAiResultsToCatalog,
  MAX_VIDEO_EXTRACTED_FRAMES,
  sanitizeAiSearchCriteria,
  validateUploadedImage,
  type ConfiguredAiProvider,
  type SupportedImageMime,
} from "@/lib/search/discovery";
import { queryRealCatalogByCriteria } from "@/lib/search/serverCatalogSearch";

interface ValidatedFrame {
  base64: string;
  mimeType: SupportedImageMime;
}

interface ParsedVisualJson {
  candidateTitles?: string[];
  genres?: string[];
  keywords?: string[];
  confidence?: "high" | "medium" | "low";
  summary?: string;
  reasons?: Array<{ title?: string; reason?: string }>;
}

function extractJsonObject(rawText: string): ParsedVisualJson | null {
  const cleaned = rawText
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as ParsedVisualJson;
  } catch {
    return null;
  }
}

async function callConfiguredVisionAi(
  provider: Exclude<ConfiguredAiProvider, null>,
  frames: ValidatedFrame[],
  mode: "image" | "video_clip"
): Promise<ParsedVisualJson | null> {
  const promptText =
    `Analyze the provided anime/manga ${
      mode === "video_clip" ? "video clip keyframes" : "screenshot"
    } to identify the title or visually similar anime/manga/films. ` +
    "Never guess with fake certainty — set confidence to 'low' if uncertain. " +
    "Return ONLY valid JSON with keys: candidateTitles (array of up to 5 titles), genres (up to 3 AniList genres), " +
    "keywords (up to 4 visual/style cues), confidence ('high'|'medium'|'low'), summary (1 concise sentence explaining what is visible and any uncertainty), " +
    "reasons (array of {title, reason}).";

  if (provider === "gemini") {
    const apiKey = (process.env.GEMINI_API_KEY || "").trim();
    const model = (process.env.GEMINI_VISION_MODEL || process.env.GEMINI_MODEL || "gemini-2.0-flash").trim();
    const parts = [
      { text: promptText },
      ...frames.map((f) => ({
        inline_data: { mime_type: f.mimeType, data: f.base64 },
      })),
    ];
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts }],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: "application/json",
          },
        }),
        signal: AbortSignal.timeout(15_000),
      }
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return extractJsonObject(json?.candidates?.[0]?.content?.parts?.[0]?.text ?? "");
  }

  const apiKey = (process.env.OPENAI_API_KEY || "").trim();
  const model = (process.env.OPENAI_VISION_MODEL || process.env.OPENAI_MODEL || "gpt-4o-mini").trim();
  const content = [
    { type: "text", text: promptText },
    ...frames.map((f) => ({
      type: "image_url",
      image_url: { url: `data:${f.mimeType};base64,${f.base64}`, detail: "low" },
    })),
  ];

  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [{ role: "user", content }],
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return null;
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return extractJsonObject(json?.choices?.[0]?.message?.content ?? "");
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
        error: formatRateLimitError(rate.retryAfterSeconds, "visual search requests"),
      },
      { status: 429 }
    );
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json(
      { success: false, error: "Expected multipart/form-data upload." },
      { status: 400 }
    );
  }

  const rawMode = String(formData.get("mode") || "image");
  const mode: "image" | "video_clip" =
    rawMode === "video_clip" ? "video_clip" : "image";

  // Collect uploaded image or extracted video frames (max 3 frames, never raw large video)
  const rawFiles: File[] = [];
  if (mode === "image") {
    const file = formData.get("file");
    if (file instanceof File) rawFiles.push(file);
  } else {
    for (let i = 0; i < MAX_VIDEO_EXTRACTED_FRAMES; i++) {
      const f = formData.get(`frame${i}`);
      if (f instanceof File) rawFiles.push(f);
    }
  }

  if (rawFiles.length === 0) {
    return NextResponse.json(
      {
        success: false,
        error:
          mode === "video_clip"
            ? "No extracted video frames were provided. Please select a valid MP4 or WebM clip."
            : "Please upload a JPEG, PNG, or WebP screenshot.",
      },
      { status: 400 }
    );
  }

  // Strictly validate binary magic bytes & size on the server for EVERY frame
  const validatedFrames: ValidatedFrame[] = [];
  for (const file of rawFiles.slice(0, MAX_VIDEO_EXTRACTED_FRAMES)) {
    const arrayBuf = await file.arrayBuffer();
    const bytes = new Uint8Array(arrayBuf);
    const check = validateUploadedImage({
      bytes,
      size: bytes.byteLength,
      declaredMime: file.type || null,
    });
    if (!check.valid) {
      return NextResponse.json(
        { success: false, error: check.error },
        { status: 400 }
      );
    }
    validatedFrames.push({
      base64: Buffer.from(bytes).toString("base64"),
      mimeType: check.detectedMime,
    });
  }

  const provider = getConfiguredAiProvider();
  if (!provider) {
    return NextResponse.json(
      {
        success: false,
        configured: false,
        provider: null,
        validatedFrames: validatedFrames.length,
        error:
          mode === "video_clip"
            ? `Video clip recognition is currently unavailable because no server-side vision AI provider (GEMINI_API_KEY or OPENAI_API_KEY) is configured. ${validatedFrames.length} keyframe(s) were extracted and validated safely; please use Text Search in the meantime.`
            : "Screenshot recognition is currently unavailable because no server-side vision AI provider (GEMINI_API_KEY or OPENAI_API_KEY) is configured. Your image passed security validation; please use Text Search in the meantime.",
      },
      { status: 503 }
    );
  }

  try {
    const parsed = await callConfiguredVisionAi(provider, validatedFrames, mode);
    if (!parsed) {
      return NextResponse.json(
        {
          success: false,
          configured: true,
          provider,
          error:
            "The vision provider could not analyze this upload right now. Please try another screenshot or use Text Search.",
        },
        { status: 502 }
      );
    }

    const criteria = sanitizeAiSearchCriteria(parsed);
    const catalogItems = await queryRealCatalogByCriteria(criteria, 12);
    const uncertaintyNote =
      criteria.confidence === "low"
        ? "Visual match confidence is low — results below are catalog candidates based on visual cues."
        : criteria.summary || "Matched from visual analysis against the Nayozu catalog.";

    const grounded = groundAiResultsToCatalog(
      catalogItems,
      Array.isArray(parsed.reasons) ? parsed.reasons : [],
      uncertaintyNote
    );

    return NextResponse.json({
      success: true,
      configured: true,
      provider,
      confidence: criteria.confidence,
      summary: uncertaintyNote,
      results: grounded,
    });
  } catch {
    return NextResponse.json(
      {
        success: false,
        configured: true,
        provider,
        error:
          "Visual discovery timed out contacting the configured vision provider. Please retry or use Text Search.",
      },
      { status: 502 }
    );
  }
}
