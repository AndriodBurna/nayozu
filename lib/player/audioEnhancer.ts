/**
 * Nayozu — Web Audio API Audio Boost, Clipping Protection & Auto Loudness Engine
 *
 * Processing Chain (when active):
 *   HTMLMediaElement
 *     → MediaElementAudioSourceNode (created strictly once per HTMLMediaElement)
 *     → DynamicsCompressorNode      (Auto Loudness gentle dialogue leveler; 1:1 bypass when Off)
 *     → GainNode                    (Auto Loudness makeup gain; 1.0 when Off)
 *     → GainNode                    (Manual Audio Boost: 1.0x–3.0x for 100%–300%)
 *     → DynamicsCompressorNode      (Peak / Clipping Protection Limiter; 1:1 bypass at 100% + Off)
 *     → AudioDestinationNode
 *
 * Design & Safety Guarantees:
 * - Lazy initialization: at 100% boost with Auto Loudness Off (default), no AudioContext or
 *   MediaElementAudioSourceNode is created, preserving 100% untouched native playback.
 * - Single MediaElementAudioSourceNode per HTMLMediaElement (tracked via WeakMap), preventing
 *   duplicate graphs and `InvalidStateError` across React rerenders or source switches.
 * - Autoplay-policy safe: never hijacks an HTMLMediaElement while AudioContext is suspended
 *   without a user interaction, preventing silent playback on page reload.
 * - Cross-origin safe: verifies same-origin / CORS readiness before attaching Web Audio, and
 *   surfaces an honest limitation instead of silencing playback when unsupported.
 * - Smooth parameter transitions (`setTargetAtTime`) prevent audible clicks or sudden jumps.
 * - Normal HTMLMediaElement `volume` (0–1) and `muted` apply upstream of the audio graph,
 *   remaining completely independent and functional at all boost levels.
 *
 * Technical limitation note:
 * Web Audio amplification increases the media signal before it reaches the OS audio mixer.
 * It cannot override physical speaker limits, OS volume ceilings, or a muted device, and
 * dynamics compression reduces — but cannot guarantee complete elimination of — distortion
 * or hearing risk at excessive listening volumes.
 */

export const AUDIO_BOOST_MIN_PERCENT = 100;
export const AUDIO_BOOST_MAX_PERCENT = 300;
export const AUDIO_BOOST_DEFAULT_PERCENT = 100;

export const AUDIO_BOOST_PRESETS = [
  100, 125, 150, 175, 200, 250, 300,
] as const;

export type AudioBoostPreset = (typeof AUDIO_BOOST_PRESETS)[number];

export type AudioEnhancerStatus =
  | "bypass" // 100% boost & Auto Loudness off, native audio untouched
  | "active" // Web Audio graph attached and AudioContext running
  | "suspended" // Web Audio graph attached, AudioContext suspended/interrupted (auto-recovers on interaction/play)
  | "awaiting-interaction" // User has boost/loudness enabled, waiting for user gesture before capturing media element
  | "unsupported"; // Web Audio unavailable or source incompatible (normal audio preserved)

export interface AudioEnhancerState {
  status: AudioEnhancerStatus;
  boostPercent: number;
  effectiveGain: number;
  autoLoudness: boolean;
  limiterActive: boolean;
  limitationReason: string | null;
}

export interface AudioParamLike {
  value: number;
  setTargetAtTime?: (target: number, startTime: number, timeConstant: number) => void;
  setValueAtTime?: (value: number, startTime: number) => void;
}

export interface GainNodeLike {
  gain: AudioParamLike;
  connect: (destination: unknown) => unknown;
  disconnect: () => void;
}

export interface DynamicsCompressorNodeLike {
  threshold: AudioParamLike;
  knee: AudioParamLike;
  ratio: AudioParamLike;
  attack: AudioParamLike;
  release: AudioParamLike;
  connect: (destination: unknown) => unknown;
  disconnect: () => void;
}

export interface MediaElementSourceNodeLike {
  connect: (destination: unknown) => unknown;
  disconnect: () => void;
}

export interface AudioContextLike {
  readonly state: AudioContextState | "interrupted";
  readonly currentTime: number;
  readonly destination: unknown;
  createMediaElementSource: (el: HTMLMediaElement) => MediaElementSourceNodeLike;
  createGain: () => GainNodeLike;
  createDynamicsCompressor: () => DynamicsCompressorNodeLike;
  resume: () => Promise<void>;
  close: () => Promise<void>;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export type AudioContextConstructor = new () => AudioContextLike;

export interface WebAudioSupportCheckInput {
  sourceUrl?: string | null;
  isOfficial?: boolean;
  pageOrigin?: string | null;
  videoCrossOrigin?: string | null;
  AudioContextCtor?: AudioContextConstructor | null;
}

export interface WebAudioSupportCheckResult {
  supported: boolean;
  reason: string | null;
}

export interface AudioEnhancerSyncInput {
  videoEl: HTMLMediaElement | null;
  sourceUrl?: string | null;
  isOfficial?: boolean;
  boostPercent: number;
  autoLoudness: boolean;
  fromUserGesture?: boolean;
}

// Gentle Auto Loudness dynamics settings (dialogue-focused without heavy pumping)
export const AUTO_LOUDNESS_COMPRESSOR_SETTINGS = {
  threshold: -24, // dB — lifts quiet anime dialogue smoothly
  knee: 18, // dB — wide soft knee prevents abrupt pumping
  ratio: 3.2, // moderate compression preserves musical/OST dynamics
  attack: 0.015, // 15 ms — preserves consonant/transient clarity
  release: 0.25, // 250 ms — smooth release avoids pumping artifacts
  makeupGain: 1.45, // ~+3.2 dB gentle dialogue lift
} as const;

// Output peak / clipping protection limiter settings
export const SAFETY_LIMITER_SETTINGS = {
  threshold: -1.5, // dB — catches peaks just below 0 dBFS
  knee: 3, // dB — tight transition into limiting
  ratio: 18, // strong peak limiting to reduce harsh digital clipping
  attack: 0.002, // 2 ms — fast transient catch
  release: 0.08, // 80 ms — quick transparent recovery
} as const;

// Transparent 1:1 bypass settings for DynamicsCompressorNode
const BYPASS_COMPRESSOR_SETTINGS = {
  threshold: 0,
  knee: 0,
  ratio: 1,
  attack: 0.005,
  release: 0.1,
} as const;

const PARAM_RAMP_TIME_CONSTANT_SEC = 0.025; // ~25ms smooth ramp (no sudden loudness jumps)

/**
 * Clamps an audio boost percentage to the safe supported range [100, 300].
 */
export function clampAudioBoostPercent(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return AUDIO_BOOST_DEFAULT_PERCENT;
  }
  return Math.min(
    Math.max(Math.round(raw), AUDIO_BOOST_MIN_PERCENT),
    AUDIO_BOOST_MAX_PERCENT
  );
}

/**
 * Converts a boost percentage (100..300) into a linear Web Audio GainNode multiplier (1.0..3.0).
 */
export function audioBoostPercentToGain(boostPercent: number): number {
  return clampAudioBoostPercent(boostPercent) / 100;
}

/**
 * Resolves the browser's AudioContext constructor safely (including webkitAudioContext fallback).
 */
export function getBrowserAudioContextConstructor(): AudioContextConstructor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

/**
 * Checks whether Web Audio amplification can safely receive untainted audio for the current source.
 * Never weakens CORS or proxy security; returns an honest limitation when unsupported.
 */
export function checkWebAudioSupport(
  input: WebAudioSupportCheckInput
): WebAudioSupportCheckResult {
  if (input.isOfficial) {
    return {
      supported: false,
      reason:
        "Audio Boost is unavailable for embedded official players due to cross-origin iframe isolation.",
    };
  }

  const ctor =
    input.AudioContextCtor !== undefined
      ? input.AudioContextCtor
      : getBrowserAudioContextConstructor();
  if (!ctor) {
    return {
      supported: false,
      reason:
        "Your browser does not support Web Audio API amplification. Normal volume controls still work.",
    };
  }

  const src = (input.sourceUrl ?? "").trim();
  if (!src) {
    return { supported: true, reason: null };
  }

  // Relative same-origin proxy URLs (e.g. /api/anime-sdk/proxy?...) and MSE blob URLs are always same-origin
  if (src.startsWith("/") || src.startsWith("blob:")) {
    return { supported: true, reason: null };
  }

  const pageOrigin =
    input.pageOrigin ??
    (typeof window !== "undefined" ? window.location.origin : null);

  try {
    const parsed = new URL(src, pageOrigin ?? "http://localhost");
    if (pageOrigin && parsed.origin === pageOrigin) {
      return { supported: true, reason: null };
    }
    // Cross-origin direct media URL: only safe with Web Audio if CORS mode (`crossOrigin="anonymous"`) is enabled
    const corsAttr = (input.videoCrossOrigin ?? "").trim().toLowerCase();
    if (corsAttr === "anonymous" || corsAttr === "use-credentials") {
      return { supported: true, reason: null };
    }
    return {
      supported: false,
      reason:
        "This cross-origin video source does not allow Web Audio processing. Normal playback is preserved.",
    };
  } catch {
    return {
      supported: false,
      reason:
        "Audio Boost could not verify this stream URL for Web Audio processing.",
    };
  }
}

function setSmoothAudioParam(
  param: AudioParamLike,
  target: number,
  now: number,
  immediate = false
): void {
  if (!immediate && typeof param.setTargetAtTime === "function") {
    param.setTargetAtTime(target, now, PARAM_RAMP_TIME_CONSTANT_SEC);
  } else if (typeof param.setValueAtTime === "function") {
    param.setValueAtTime(target, now);
  } else {
    param.value = target;
  }
}

function applyCompressorSettings(
  node: DynamicsCompressorNodeLike,
  settings: {
    threshold: number;
    knee: number;
    ratio: number;
    attack: number;
    release: number;
  },
  now: number,
  immediate = false
): void {
  setSmoothAudioParam(node.threshold, settings.threshold, now, immediate);
  setSmoothAudioParam(node.knee, settings.knee, now, immediate);
  setSmoothAudioParam(node.ratio, settings.ratio, now, immediate);
  setSmoothAudioParam(node.attack, settings.attack, now, immediate);
  setSmoothAudioParam(node.release, settings.release, now, immediate);
}

interface BoundMediaGraph {
  videoEl: HTMLMediaElement;
  ctx: AudioContextLike;
  source: MediaElementSourceNodeLike;
  loudnessCompressor: DynamicsCompressorNodeLike;
  loudnessMakeupGain: GainNodeLike;
  boostGain: GainNodeLike;
  safetyLimiter: DynamicsCompressorNodeLike;
}

/**
 * Stateful controller managing one clean Web Audio processing graph per player instance.
 * Safe to instantiate once in a `useRef` inside `MediaPlayer` and dispose on unmount.
 */
export class PlayerAudioEnhancer {
  private readonly AudioContextCtor: AudioContextConstructor | null;
  private readonly pageOrigin: string | null;
  private readonly onStateChange?: (state: AudioEnhancerState) => void;

  // WeakMap ensures we NEVER call createMediaElementSource twice on the same HTMLMediaElement
  private readonly elementGraphs = new WeakMap<HTMLMediaElement, BoundMediaGraph>();
  private ctx: AudioContextLike | null = null;
  private activeGraph: BoundMediaGraph | null = null;
  private stateChangeListener: (() => void) | null = null;
  private disposed = false;

  private currentState: AudioEnhancerState = {
    status: "bypass",
    boostPercent: AUDIO_BOOST_DEFAULT_PERCENT,
    effectiveGain: 1,
    autoLoudness: false,
    limiterActive: false,
    limitationReason: null,
  };

  // Diagnostics for tests and debugging
  public mediaElementSourceCreateCount = 0;

  constructor(options?: {
    AudioContextCtor?: AudioContextConstructor | null;
    pageOrigin?: string | null;
    onStateChange?: (state: AudioEnhancerState) => void;
  }) {
    this.AudioContextCtor =
      options?.AudioContextCtor !== undefined
        ? options.AudioContextCtor
        : getBrowserAudioContextConstructor();
    this.pageOrigin =
      options?.pageOrigin !== undefined
        ? options.pageOrigin
        : typeof window !== "undefined"
          ? window.location.origin
          : null;
    this.onStateChange = options?.onStateChange;
  }

  public getState(): AudioEnhancerState {
    return { ...this.currentState };
  }

  public getActiveNodes(): {
    boostGain: GainNodeLike | null;
    loudnessMakeupGain: GainNodeLike | null;
    loudnessCompressor: DynamicsCompressorNodeLike | null;
    safetyLimiter: DynamicsCompressorNodeLike | null;
    context: AudioContextLike | null;
  } {
    return {
      boostGain: this.activeGraph?.boostGain ?? null,
      loudnessMakeupGain: this.activeGraph?.loudnessMakeupGain ?? null,
      loudnessCompressor: this.activeGraph?.loudnessCompressor ?? null,
      safetyLimiter: this.activeGraph?.safetyLimiter ?? null,
      context: this.ctx,
    };
  }

  private emitState(next: AudioEnhancerState): AudioEnhancerState {
    this.currentState = next;
    this.onStateChange?.(next);
    return { ...next };
  }

  private ensureAudioContext(): AudioContextLike | null {
    if (this.disposed || !this.AudioContextCtor) return null;
    if (this.ctx && this.ctx.state !== "closed") {
      return this.ctx;
    }

    const ctx = new this.AudioContextCtor();
    this.ctx = ctx;

    const listener = () => {
      if (this.disposed || this.ctx !== ctx) return;
      if (!this.activeGraph) return;
      const isEnhanced =
        this.currentState.boostPercent > AUDIO_BOOST_MIN_PERCENT ||
        this.currentState.autoLoudness;
      if (ctx.state === "running") {
        this.emitState({
          ...this.currentState,
          status: isEnhanced ? "active" : "bypass",
          limitationReason: null,
        });
      } else if (ctx.state === "suspended" || ctx.state === "interrupted") {
        this.emitState({
          ...this.currentState,
          status: "suspended",
        });
      }
    };
    this.stateChangeListener = listener;
    ctx.addEventListener?.("statechange", listener);

    return ctx;
  }

  private disconnectGraph(graph: BoundMediaGraph): void {
    try {
      graph.source.disconnect();
    } catch {
      // Ignore disconnect errors on torn-down nodes
    }
    try {
      graph.loudnessCompressor.disconnect();
    } catch {
      // Ignore
    }
    try {
      graph.loudnessMakeupGain.disconnect();
    } catch {
      // Ignore
    }
    try {
      graph.boostGain.disconnect();
    } catch {
      // Ignore
    }
    try {
      graph.safetyLimiter.disconnect();
    } catch {
      // Ignore
    }
  }

  private attachElementGraph(
    videoEl: HTMLMediaElement,
    ctx: AudioContextLike
  ): BoundMediaGraph {
    const existing = this.elementGraphs.get(videoEl);
    if (existing && existing.ctx === ctx) {
      this.activeGraph = existing;
      return existing;
    }

    // If a different video element was previously active, disconnect its processing nodes cleanly
    if (this.activeGraph && this.activeGraph.videoEl !== videoEl) {
      this.disconnectGraph(this.activeGraph);
      this.activeGraph = null;
    }

    const source = ctx.createMediaElementSource(videoEl);
    this.mediaElementSourceCreateCount += 1;

    const loudnessCompressor = ctx.createDynamicsCompressor();
    const loudnessMakeupGain = ctx.createGain();
    const boostGain = ctx.createGain();
    const safetyLimiter = ctx.createDynamicsCompressor();

    // Forward-only processing chain (zero feedback loop):
    // HTMLMediaElement → Source → AutoLoudnessCompressor → MakeupGain → BoostGain → SafetyLimiter → Destination
    source.connect(loudnessCompressor);
    loudnessCompressor.connect(loudnessMakeupGain);
    loudnessMakeupGain.connect(boostGain);
    boostGain.connect(safetyLimiter);
    safetyLimiter.connect(ctx.destination);

    const graph: BoundMediaGraph = {
      videoEl,
      ctx,
      source,
      loudnessCompressor,
      loudnessMakeupGain,
      boostGain,
      safetyLimiter,
    };

    this.elementGraphs.set(videoEl, graph);
    this.activeGraph = graph;
    return graph;
  }

  private applyGraphParameters(
    graph: BoundMediaGraph,
    boostPercent: number,
    autoLoudness: boolean,
    immediate = false
  ): void {
    const now = Number.isFinite(graph.ctx.currentTime) ? graph.ctx.currentTime : 0;
    const gainValue = audioBoostPercentToGain(boostPercent);
    const needsLimiter = boostPercent > AUDIO_BOOST_MIN_PERCENT || autoLoudness;

    // 1. Auto Loudness gentle compressor + makeup gain
    if (autoLoudness) {
      applyCompressorSettings(
        graph.loudnessCompressor,
        AUTO_LOUDNESS_COMPRESSOR_SETTINGS,
        now,
        immediate
      );
      setSmoothAudioParam(
        graph.loudnessMakeupGain.gain,
        AUTO_LOUDNESS_COMPRESSOR_SETTINGS.makeupGain,
        now,
        immediate
      );
    } else {
      applyCompressorSettings(
        graph.loudnessCompressor,
        BYPASS_COMPRESSOR_SETTINGS,
        now,
        immediate
      );
      setSmoothAudioParam(graph.loudnessMakeupGain.gain, 1.0, now, immediate);
    }

    // 2. Manual Audio Boost gain (1.0..3.0)
    setSmoothAudioParam(graph.boostGain.gain, gainValue, now, immediate);

    // 3. Output peak / clipping protection limiter
    applyCompressorSettings(
      graph.safetyLimiter,
      needsLimiter ? SAFETY_LIMITER_SETTINGS : BYPASS_COMPRESSOR_SETTINGS,
      now,
      immediate
    );
  }

  /**
   * Synchronizes the Web Audio graph with the current video element, source, boost level,
   * and Auto Loudness toggle. Safe to call repeatedly across rerenders and source switches.
   */
  public async sync(input: AudioEnhancerSyncInput): Promise<AudioEnhancerState> {
    if (this.disposed) {
      return this.getState();
    }

    const boostPercent = clampAudioBoostPercent(input.boostPercent);
    const autoLoudness = Boolean(input.autoLoudness);
    const effectiveGain = audioBoostPercentToGain(boostPercent);
    const needsProcessing = boostPercent > AUDIO_BOOST_MIN_PERCENT || autoLoudness;

    const support = checkWebAudioSupport({
      sourceUrl: input.sourceUrl,
      isOfficial: input.isOfficial,
      pageOrigin: this.pageOrigin,
      videoCrossOrigin: input.videoEl?.crossOrigin ?? null,
      AudioContextCtor: this.AudioContextCtor,
    });

    if (!support.supported) {
      // Never capture an unsupported source; preserve untouched native audio!
      return this.emitState({
        status: "unsupported",
        boostPercent,
        effectiveGain: 1,
        autoLoudness,
        limiterActive: false,
        limitationReason: support.reason,
      });
    }

    if (!input.videoEl) {
      return this.emitState({
        status: needsProcessing ? "awaiting-interaction" : "bypass",
        boostPercent,
        effectiveGain: needsProcessing ? effectiveGain : 1,
        autoLoudness,
        limiterActive: needsProcessing,
        limitationReason: null,
      });
    }

    const existingGraph = this.elementGraphs.get(input.videoEl) ?? null;

    // Lazy bypass: if user has normal 100% boost + Auto Loudness Off and we have never
    // captured this video element, keep native playback 100% untouched!
    if (!needsProcessing && !existingGraph) {
      return this.emitState({
        status: "bypass",
        boostPercent: AUDIO_BOOST_DEFAULT_PERCENT,
        effectiveGain: 1,
        autoLoudness: false,
        limiterActive: false,
        limitationReason: null,
      });
    }

    // If graph is already attached to this element, update parameters smoothly & resume if suspended
    if (existingGraph) {
      this.activeGraph = existingGraph;
      const ctx = existingGraph.ctx;

      if (
        (ctx.state === "suspended" || ctx.state === "interrupted") &&
        (input.fromUserGesture || needsProcessing)
      ) {
        try {
          await ctx.resume();
        } catch {
          // Will recover on next user gesture / play event
        }
      }

      if (this.disposed) return this.getState();

      this.applyGraphParameters(existingGraph, boostPercent, autoLoudness, false);

      const status: AudioEnhancerStatus =
        ctx.state === "running"
          ? needsProcessing
            ? "active"
            : "bypass"
          : "suspended";

      return this.emitState({
        status,
        boostPercent,
        effectiveGain,
        autoLoudness,
        limiterActive: needsProcessing,
        limitationReason: null,
      });
    }

    // First-time graph creation (only reached when needsProcessing === true)
    let ctx: AudioContextLike | null = null;
    try {
      ctx = this.ensureAudioContext();
    } catch {
      ctx = null;
    }

    if (!ctx) {
      return this.emitState({
        status: "unsupported",
        boostPercent,
        effectiveGain: 1,
        autoLoudness,
        limiterActive: false,
        limitationReason:
          "Audio Boost could not initialize Web Audio in this browser. Normal playback is preserved.",
      });
    }

    // Autoplay-policy guard: try to resume AudioContext BEFORE capturing the <video> element.
    // If browser refuses resume because there has been no user gesture yet, do NOT hijack the
    // <video> element (otherwise video could play silently). Keep native audio audible until
    // the user interacts!
    if (ctx.state === "suspended" || ctx.state === "interrupted") {
      try {
        await ctx.resume();
      } catch {
        // Autoplay policy blocked resume before interaction
      }
    }

    if (this.disposed) return this.getState();

    if (ctx.state !== "running" && !input.fromUserGesture) {
      return this.emitState({
        status: "awaiting-interaction",
        boostPercent,
        effectiveGain: 1,
        autoLoudness,
        limiterActive: false,
        limitationReason: null,
      });
    }

    try {
      const graph = this.attachElementGraph(input.videoEl, ctx);
      this.applyGraphParameters(graph, boostPercent, autoLoudness, true);

      const status: AudioEnhancerStatus =
        ctx.state === "running" ? "active" : "suspended";

      return this.emitState({
        status,
        boostPercent,
        effectiveGain,
        autoLoudness,
        limiterActive: needsProcessing,
        limitationReason: null,
      });
    } catch {
      return this.emitState({
        status: "unsupported",
        boostPercent,
        effectiveGain: 1,
        autoLoudness,
        limiterActive: false,
        limitationReason:
          "Audio Boost could not attach to this media stream. Normal playback is preserved.",
      });
    }
  }

  /**
   * Attempts to recover a suspended or interrupted AudioContext (e.g. on play or user click).
   */
  public async resumeIfSuspended(): Promise<boolean> {
    if (this.disposed || !this.ctx) return false;
    if (this.ctx.state === "running") return true;
    if (this.ctx.state === "closed") return false;
    try {
      await this.ctx.resume();
      const running = (this.ctx.state as string) === "running";
      if (running && this.activeGraph) {
        const isEnhanced =
          this.currentState.boostPercent > AUDIO_BOOST_MIN_PERCENT ||
          this.currentState.autoLoudness;
        this.emitState({
          ...this.currentState,
          status: isEnhanced ? "active" : "bypass",
          limitationReason: null,
        });
      }
      return running;
    } catch {
      return false;
    }
  }

  /**
   * Cleanly disconnects all Web Audio nodes and closes the AudioContext on player teardown.
   */
  public async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    if (this.activeGraph) {
      this.disconnectGraph(this.activeGraph);
      this.activeGraph = null;
    }

    const ctx = this.ctx;
    this.ctx = null;
    if (ctx) {
      if (this.stateChangeListener) {
        try {
          ctx.removeEventListener?.("statechange", this.stateChangeListener);
        } catch {
          // Ignore
        }
        this.stateChangeListener = null;
      }
      if (ctx.state !== "closed") {
        try {
          await ctx.close();
        } catch {
          // Ignore close errors
        }
      }
    }
  }
}
