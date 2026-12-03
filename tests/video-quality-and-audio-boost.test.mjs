import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = path.resolve(process.cwd(), `${specifier.slice(2)}.ts`);
      return nextResolve(pathToFileURL(target).href, context);
    }
    return nextResolve(specifier, context);
  },
});

const {
  applyHlsQualitySelection,
  extractDirectMp4QualityOptions,
  extractHlsQualityOptions,
  findQualityOptionByHlsLevelIndex,
  formatQualityHeightLabel,
  getQualityLimitationMessage,
  resolvePreferredQualityOption,
} = await import("../lib/player/videoQuality.ts");

const {
  AUDIO_BOOST_DEFAULT_PERCENT,
  AUDIO_BOOST_MAX_PERCENT,
  AUDIO_BOOST_MIN_PERCENT,
  AUDIO_BOOST_PRESETS,
  audioBoostPercentToGain,
  AUTO_LOUDNESS_COMPRESSOR_SETTINGS,
  checkWebAudioSupport,
  clampAudioBoostPercent,
  PlayerAudioEnhancer,
  SAFETY_LIMITER_SETTINGS,
} = await import("../lib/player/audioEnhancer.ts");

const {
  DEFAULT_PLAYBACK_PREFERENCES,
  loadLocalPlaybackPreferences,
  mergePlaybackPreferences,
  sanitizePlaybackPreferences,
  saveLocalPlaybackPreferences,
} = await import("../lib/player/playerPreferences.ts");

const {
  resolveAnimeStream,
  resetResolutionCacheForTests,
} = await import("../lib/services/animeSdkService.ts");

const {
  buildSafeCorsHeaders,
  buildSignedProxyUrl,
  validateProxyTargetUrl,
  verifyProxySignature,
} = await import("../lib/services/animeSdkProxy.ts");

const {
  normalizeExternalSubtitleTracks,
  parseSubtitleContent,
  selectHlsAudioTrackIndex,
} = await import("../lib/subtitles/subtitles.ts");

const ROOT = process.cwd();
const readSource = (rel) => fs.readFileSync(path.resolve(ROOT, rel), "utf8");

// ============================================================================
// Deterministic Mock Helpers
// ============================================================================

function createMockHls(levels) {
  let currentLevel = 0;
  let nextLevel = -1;
  let loadLevel = -1;
  return {
    levels,
    get currentLevel() {
      return currentLevel;
    },
    set currentLevel(val) {
      currentLevel = val;
    },
    get nextLevel() {
      return nextLevel;
    },
    set nextLevel(val) {
      nextLevel = val;
      if (val >= 0) currentLevel = val;
    },
    get loadLevel() {
      return loadLevel;
    },
    set loadLevel(val) {
      loadLevel = val;
    },
    get autoLevelEnabled() {
      return nextLevel === -1;
    },
  };
}

function createMockAudioParam(initialValue = 0) {
  const param = {
    value: initialValue,
    rampCalls: [],
    setTargetAtTime(target, startTime, timeConstant) {
      this.value = target;
      this.rampCalls.push({ target, startTime, timeConstant });
    },
    setValueAtTime(value, startTime) {
      this.value = value;
      this.rampCalls.push({ value, startTime, immediate: true });
    },
  };
  return param;
}

function createMockAudioContextClass(options = {}) {
  const instances = [];

  class MockAudioContext {
    constructor() {
      this.state = options.initialState ?? "running";
      this.currentTime = 1.25;
      this.destination = { kind: "destination" };
      this.createdSources = [];
      this.createdGains = [];
      this.createdCompressors = [];
      this.connections = [];
      this.disconnectedCount = 0;
      this.resumeCalls = 0;
      this.closeCalls = 0;
      this.listeners = new Map();
      instances.push(this);
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }

    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }

    triggerStateChange(newState) {
      this.state = newState;
      for (const fn of this.listeners.get("statechange") ?? []) {
        fn();
      }
    }

    createMediaElementSource(el) {
      if (options.throwOnCreateSource) {
        throw new Error("InvalidStateError: Cannot create MediaElementAudioSourceNode");
      }
      const node = {
        kind: "source",
        mediaElement: el,
        connect: (dest) => {
          this.connections.push([node, dest]);
          return dest;
        },
        disconnect: () => {
          this.disconnectedCount += 1;
        },
      };
      this.createdSources.push(node);
      return node;
    }

    createGain() {
      const node = {
        kind: "gain",
        gain: createMockAudioParam(1),
        connect: (dest) => {
          this.connections.push([node, dest]);
          return dest;
        },
        disconnect: () => {
          this.disconnectedCount += 1;
        },
      };
      this.createdGains.push(node);
      return node;
    }

    createDynamicsCompressor() {
      const node = {
        kind: "compressor",
        threshold: createMockAudioParam(0),
        knee: createMockAudioParam(0),
        ratio: createMockAudioParam(1),
        attack: createMockAudioParam(0.003),
        release: createMockAudioParam(0.1),
        connect: (dest) => {
          this.connections.push([node, dest]);
          return dest;
        },
        disconnect: () => {
          this.disconnectedCount += 1;
        },
      };
      this.createdCompressors.push(node);
      return node;
    }

    async resume() {
      this.resumeCalls += 1;
      if (options.blockResume) {
        throw new Error("NotAllowedError: AudioContext resume blocked by autoplay policy");
      }
      if (options.keepSuspendedOnResume) {
        return;
      }
      this.state = "running";
    }

    async close() {
      this.closeCalls += 1;
      this.state = "closed";
    }
  }

  return { MockAudioContext, instances };
}

function createMockVideoElement(overrides = {}) {
  return {
    volume: 1,
    muted: false,
    currentTime: 42.5,
    paused: false,
    crossOrigin: "anonymous",
    src: "/api/anime-sdk/proxy?url=https%3A%2F%2Fcdn.example.com%2Fmaster.m3u8",
    ...overrides,
  };
}

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map,
  };
}

// ============================================================================
// RESOLUTION TESTS (1 - 9)
// ============================================================================

test("1 & 2. HLS levels are detected accurately (standard tiers + duplicate heights with different bitrates) without inventing resolutions", () => {
  const levels = [
    { width: 640, height: 360, bitrate: 800_000 },
    { width: 854, height: 480, bitrate: 1_400_000 },
    { width: 1280, height: 720, bitrate: 2_800_000 },
    { width: 1920, height: 1080, bitrate: 3_200_000 },
    { width: 1920, height: 1080, bitrate: 6_400_000 }, // Duplicate height, meaningfully higher bitrate
  ];

  const options = extractHlsQualityOptions(levels);

  assert.equal(options.length, 5, "Should expose all 5 real variants including distinct-bitrate 1080p pair");
  // Highest height & bitrate first
  assert.equal(options[0].height, 1080);
  assert.equal(options[0].hlsLevelIndex, 4);
  assert.equal(options[0].label, "1080p Full HD · 6.4 Mbps");

  assert.equal(options[1].height, 1080);
  assert.equal(options[1].hlsLevelIndex, 3);
  assert.equal(options[1].label, "1080p Full HD · 3.2 Mbps");

  assert.equal(options[2].label, "720p HD");
  assert.equal(options[2].hlsLevelIndex, 2);

  assert.equal(options[3].label, "480p");
  assert.equal(options[3].hlsLevelIndex, 1);

  assert.equal(options[4].label, "360p");
  assert.equal(options[4].hlsLevelIndex, 0);

  // Must NOT invent 1440p or 2160p when provider doesn't expose them
  assert.equal(options.some((o) => o.height === 1440 || o.height === 2160), false);

  // Verify 1440p and 2160p 4K labels when genuinely present
  const uhdOptions = extractHlsQualityOptions([
    { width: 2560, height: 1440, bitrate: 10_000_000 },
    { width: 3840, height: 2160, bitrate: 18_000_000 },
  ]);
  assert.equal(uhdOptions[0].label, "2160p 4K");
  assert.equal(uhdOptions[0].shortLabel, "4K");
  assert.equal(uhdOptions[1].label, "1440p");
});

test("3, 4 & 5. Auto uses ABR, manual switches to exact level disabling ABR, and returning to Auto restores ABR", () => {
  const levels = [
    { width: 640, height: 360, bitrate: 800_000 },
    { width: 1280, height: 720, bitrate: 2_500_000 },
    { width: 1920, height: 1080, bitrate: 5_000_000 },
  ];
  const hls = createMockHls(levels);
  const options = extractHlsQualityOptions(levels);

  // Start in Auto (ABR)
  const autoStart = applyHlsQualitySelection(hls, "auto", options);
  assert.equal(autoStart.applied, true);
  assert.equal(autoStart.mode, "auto");
  assert.equal(hls.nextLevel, -1);
  assert.equal(hls.autoLevelEnabled, true);

  // Manual switch to 720p HD (level index 1)
  const opt720 = options.find((o) => o.height === 720);
  assert.ok(opt720);
  const manualRes = applyHlsQualitySelection(hls, opt720, options);
  assert.equal(manualRes.applied, true);
  assert.equal(manualRes.mode, "manual");
  assert.equal(manualRes.appliedLevelIndex, 1);
  assert.equal(hls.nextLevel, 1);
  assert.equal(hls.autoLevelEnabled, false, "Manual selection must disable ABR");
  assert.equal(findQualityOptionByHlsLevelIndex(options, hls.currentLevel)?.height, 720);

  // Return to Auto restores ABR
  const backToAuto = applyHlsQualitySelection(hls, "auto", options);
  assert.equal(backToAuto.applied, true);
  assert.equal(backToAuto.mode, "auto");
  assert.equal(hls.nextLevel, -1);
  assert.equal(hls.autoLevelEnabled, true, "Returning to Auto must re-enable ABR");
});

test("6. Unavailable resolutions cannot be selected and unavailable persisted preferences fall back safely to Auto", () => {
  const levels = [
    { width: 640, height: 360, bitrate: 800_000 },
    { width: 1280, height: 720, bitrate: 2_500_000 },
  ];
  const hls = createMockHls(levels);
  const options = extractHlsQualityOptions(levels);

  // Attempting to select a fabricated 1080p option or out-of-range index must be rejected
  const bogusOption = {
    id: "hls-1080",
    label: "1080p Full HD",
    shortLabel: "1080p",
    height: 1080,
    width: 1920,
    bitrate: 5_000_000,
    bitrateLabel: "5.0 Mbps",
    frameRate: null,
    sourceKind: "hls",
    hlsLevelIndex: 99,
  };
  const rejected = applyHlsQualitySelection(hls, bogusOption, options);
  assert.equal(rejected.applied, false);
  assert.equal(hls.nextLevel, -1);

  // Persisted preference of 1440p against [360p, 720p] must NOT force a fake level
  const resolved = resolvePreferredQualityOption(options, 1440);
  assert.equal(resolved.matchedOption, null);
  assert.equal(resolved.preferredUnavailable, true);

  // Persisted preference of 720p matches cleanly
  const resolved720 = resolvePreferredQualityOption(options, 720);
  assert.equal(resolved720.matchedOption?.height, 720);
  assert.equal(resolved720.preferredUnavailable, false);
});

test("7. Direct MP4 does not invent quality options for single file; exposes only verified options for multi-MP4; native HLS shows honest limitation", () => {
  // Single Direct MP4 -> zero invented options + honest limitation message
  const singleMp4 = [
    {
      sourceUrl: "/api/anime-sdk/proxy?url=https%3A%2F%2Fcdn.example.com%2Fep1.mp4&exp=9999999999&sig=abc",
      isHLS: false,
      quality: "720p",
    },
  ];
  assert.deepEqual(extractDirectMp4QualityOptions(singleMp4), []);
  const mp4Msg = getQualityLimitationMessage("direct-mp4", 0, 720);
  assert.match(mp4Msg || "", /Single-file MP4/i);

  // Multi-source verified MP4 -> exposes only verified safe distinct MP4s (rejects unsafe javascript: URL)
  const multiMp4 = [
    {
      sourceUrl: "/api/anime-sdk/proxy?url=https%3A%2F%2Fcdn.example.com%2Fep1-480.mp4&exp=9999999999&sig=a",
      isHLS: false,
      quality: "480p",
    },
    {
      sourceUrl: "/api/anime-sdk/proxy?url=https%3A%2F%2Fcdn.example.com%2Fep1-1080.mp4&exp=9999999999&sig=b",
      isHLS: false,
      quality: "1080p",
    },
    {
      sourceUrl: "javascript:alert(1)",
      isHLS: false,
      quality: "2160p",
    },
  ];
  const mp4Opts = extractDirectMp4QualityOptions(multiMp4);
  assert.equal(mp4Opts.length, 2);
  assert.equal(mp4Opts[0].label, "1080p Full HD");
  assert.equal(mp4Opts[0].mp4StreamIndex, 1);
  assert.equal(mp4Opts[1].label, "480p");
  assert.equal(mp4Opts[1].mp4StreamIndex, 0);

  // Native HLS shows honest limitation
  const nativeMsg = getQualityLimitationMessage("native-hls", 0, 1080);
  assert.match(nativeMsg || "", /native HLS/i);
});

test("8. Missing resolution metadata in HLS manifest is handled safely without fabricating resolution tiers", () => {
  const levelsMissingMeta = [
    { height: 0, width: 0, bitrate: 950_000 },
    { bitrate: 3_400_000 },
    { attrs: { RESOLUTION: "1280x720" }, bitrate: 2_600_000 },
  ];

  const options = extractHlsQualityOptions(levelsMissingMeta);
  assert.equal(options.length, 3);

  // One level had RESOLUTION attribute -> parsed accurately as 720p HD
  assert.equal(options[0].height, 720);
  assert.equal(options[0].label, "720p HD");

  // Levels with missing resolution metadata fall back honestly to bitrate labels (never fake 1080p)
  assert.equal(options[1].height, null);
  assert.match(options[1].label, /3\.4 Mbps/);
  assert.equal(options[2].height, null);
  assert.match(options[2].label, /950 kbps/);
  assert.equal(formatQualityHeightLabel(0).shortLabel, "Auto");
});

test("9. Quality changes preserve playback position without tearing down HLS or restarting video", () => {
  const videoEl = createMockVideoElement({ currentTime: 183.4 });
  const hls = createMockHls([
    { width: 640, height: 360, bitrate: 800_000 },
    { width: 1920, height: 1080, bitrate: 5_000_000 },
  ]);
  const options = extractHlsQualityOptions(hls.levels);

  const res = applyHlsQualitySelection(hls, options[0], options);
  assert.equal(res.applied, true);
  assert.equal(hls.nextLevel, 1, "Uses seamless nextLevel switch");
  assert.equal(videoEl.currentTime, 183.4, "Playback position must not be reset");

  // Verify MediaPlayer's main HLS useEffect does NOT re-run on quality or audio boost state changes
  const playerSrc = readSource("components/media-player.tsx");
  const hlsEffectMatch = playerSrc.match(
    /initPlayback\(\);[\s\S]*?return \(\) => \{[\s\S]*?\}, \[([\s\S]*?)\]\);/
  );
  assert.ok(hlsEffectMatch, "Main playback lifecycle effect must exist");
  const depList = hlsEffectMatch[1];
  assert.ok(!depList.includes("selectedQualityOptionId"), "Changing HLS quality must not tear down HLS effect");
  assert.ok(!depList.includes("playbackPreferences"), "Changing audio boost/quality prefs must not tear down HLS effect");
  assert.ok(!depList.includes("audioEnhancerState"), "Audio enhancer state must not tear down HLS effect");
});

// ============================================================================
// AUDIO BOOST TESTS (10 - 20)
// ============================================================================

test("10 & 11. Default boost is 100% (disabled / lazy bypass) and gain calculations + clamping are exact", async () => {
  assert.equal(AUDIO_BOOST_DEFAULT_PERCENT, 100);
  assert.equal(AUDIO_BOOST_MIN_PERCENT, 100);
  assert.equal(AUDIO_BOOST_MAX_PERCENT, 300);
  assert.deepEqual([...AUDIO_BOOST_PRESETS], [100, 125, 150, 175, 200, 250, 300]);
  assert.equal(DEFAULT_PLAYBACK_PREFERENCES.audioBoostPercent, 100);
  assert.equal(DEFAULT_PLAYBACK_PREFERENCES.autoLoudness, false);

  assert.equal(audioBoostPercentToGain(100), 1.0);
  assert.equal(audioBoostPercentToGain(125), 1.25);
  assert.equal(audioBoostPercentToGain(150), 1.5);
  assert.equal(audioBoostPercentToGain(175), 1.75);
  assert.equal(audioBoostPercentToGain(200), 2.0);
  assert.equal(audioBoostPercentToGain(250), 2.5);
  assert.equal(audioBoostPercentToGain(300), 3.0);

  // Clamping out-of-range values safely
  assert.equal(clampAudioBoostPercent(50), 100);
  assert.equal(clampAudioBoostPercent(500), 300);
  assert.equal(clampAudioBoostPercent(Number.NaN), 100);

  // At default 100% + Auto Loudness Off, NO AudioContext or MediaElementAudioSourceNode is created
  const { MockAudioContext, instances } = createMockAudioContextClass();
  const enhancer = new PlayerAudioEnhancer({
    AudioContextCtor: MockAudioContext,
    pageOrigin: "http://localhost:3000",
  });
  const videoEl = createMockVideoElement();

  const state = await enhancer.sync({
    videoEl,
    sourceUrl: videoEl.src,
    isOfficial: false,
    boostPercent: 100,
    autoLoudness: false,
    fromUserGesture: false,
  });

  assert.equal(state.status, "bypass");
  assert.equal(state.effectiveGain, 1);
  assert.equal(state.limiterActive, false);
  assert.equal(instances.length, 0, "Default 100% must leave native audio untouched");
  assert.equal(enhancer.mediaElementSourceCreateCount, 0);
});

test("12. Boost changes update the Boost GainNode smoothly, enable clipping limiter, and keep Auto Loudness independent", async () => {
  const { MockAudioContext, instances } = createMockAudioContextClass();
  const enhancer = new PlayerAudioEnhancer({
    AudioContextCtor: MockAudioContext,
    pageOrigin: "http://localhost:3000",
  });
  const videoEl = createMockVideoElement();

  // Raise boost to 200% (Auto Loudness Off)
  const s200 = await enhancer.sync({
    videoEl,
    sourceUrl: videoEl.src,
    isOfficial: false,
    boostPercent: 200,
    autoLoudness: false,
    fromUserGesture: true,
  });

  assert.equal(s200.status, "active");
  assert.equal(s200.effectiveGain, 2.0);
  assert.equal(s200.limiterActive, true);
  assert.equal(instances.length, 1);

  const nodes = enhancer.getActiveNodes();
  assert.equal(nodes.boostGain.gain.value, 2.0);
  assert.equal(nodes.loudnessMakeupGain.gain.value, 1.0, "Auto Loudness makeup stays 1.0 when Off");
  assert.equal(nodes.loudnessCompressor.ratio.value, 1, "Auto Loudness compressor stays 1:1 bypass when Off");
  assert.equal(nodes.safetyLimiter.ratio.value, SAFETY_LIMITER_SETTINGS.ratio, "Peak limiter active");
  assert.equal(nodes.safetyLimiter.threshold.value, SAFETY_LIMITER_SETTINGS.threshold);

  // Raise boost to 300% -> smooth ramp on boostGain
  const s300 = await enhancer.sync({
    videoEl,
    sourceUrl: videoEl.src,
    isOfficial: false,
    boostPercent: 300,
    autoLoudness: false,
    fromUserGesture: true,
  });
  assert.equal(s300.effectiveGain, 3.0);
  assert.equal(nodes.boostGain.gain.value, 3.0);
  assert.ok(nodes.boostGain.gain.rampCalls.length >= 2);

  // Enable Auto Loudness independently while dropping boost back to 100%
  const sLoud = await enhancer.sync({
    videoEl,
    sourceUrl: videoEl.src,
    isOfficial: false,
    boostPercent: 100,
    autoLoudness: true,
    fromUserGesture: true,
  });
  assert.equal(sLoud.status, "active");
  assert.equal(sLoud.autoLoudness, true);
  assert.equal(nodes.boostGain.gain.value, 1.0);
  assert.equal(nodes.loudnessCompressor.ratio.value, AUTO_LOUDNESS_COMPRESSOR_SETTINGS.ratio);
  assert.equal(nodes.loudnessMakeupGain.gain.value, AUTO_LOUDNESS_COMPRESSOR_SETTINGS.makeupGain);
  assert.equal(nodes.safetyLimiter.ratio.value, SAFETY_LIMITER_SETTINGS.ratio);

  // Return both to normal (100% + Auto Loudness Off) -> unity bypass
  const sNormal = await enhancer.sync({
    videoEl,
    sourceUrl: videoEl.src,
    isOfficial: false,
    boostPercent: 100,
    autoLoudness: false,
    fromUserGesture: true,
  });
  assert.equal(sNormal.status, "bypass");
  assert.equal(nodes.boostGain.gain.value, 1.0);
  assert.equal(nodes.loudnessMakeupGain.gain.value, 1.0);
  assert.equal(nodes.safetyLimiter.ratio.value, 1);

  await enhancer.dispose();
});

test("13 & 14. Normal volume (0-100%), mute, and zero-volume remain independent and functional with Audio Boost", async () => {
  const { MockAudioContext } = createMockAudioContextClass();
  const enhancer = new PlayerAudioEnhancer({
    AudioContextCtor: MockAudioContext,
    pageOrigin: "http://localhost:3000",
  });
  const videoEl = createMockVideoElement({ volume: 0.65, muted: false });

  await enhancer.sync({
    videoEl,
    sourceUrl: videoEl.src,
    isOfficial: false,
    boostPercent: 250,
    autoLoudness: false,
    fromUserGesture: true,
  });

  // Boost must not overwrite normal HTMLMediaElement volume or mute
  assert.equal(videoEl.volume, 0.65);
  assert.equal(videoEl.muted, false);
  assert.equal(enhancer.getActiveNodes().boostGain.gain.value, 2.5);

  // User mutes or sets volume to 0 -> remains intact independently of boost
  videoEl.muted = true;
  videoEl.volume = 0;
  await enhancer.sync({
    videoEl,
    sourceUrl: videoEl.src,
    isOfficial: false,
    boostPercent: 250,
    autoLoudness: false,
    fromUserGesture: true,
  });
  assert.equal(videoEl.muted, true);
  assert.equal(videoEl.volume, 0);
  assert.equal(enhancer.getActiveNodes().boostGain.gain.value, 2.5);

  await enhancer.dispose();
});

test("15 & 16. Audio graph is never duplicated across rerenders and survives video source changes", async () => {
  const { MockAudioContext, instances } = createMockAudioContextClass();
  const enhancer = new PlayerAudioEnhancer({
    AudioContextCtor: MockAudioContext,
    pageOrigin: "http://localhost:3000",
  });
  const videoEl = createMockVideoElement();

  // Repeated syncs on episode 1
  for (const pct of [125, 150, 200, 200, 175]) {
    await enhancer.sync({
      videoEl,
      sourceUrl: "/api/anime-sdk/proxy?url=https%3A%2F%2Fcdn.example.com%2Fep1.m3u8",
      isOfficial: false,
      boostPercent: pct,
      autoLoudness: false,
      fromUserGesture: true,
    });
  }

  // Switch to episode 2 (different proxy URL, same <video> element)
  const ep2State = await enhancer.sync({
    videoEl,
    sourceUrl: "/api/anime-sdk/proxy?url=https%3A%2F%2Fcdn.example.com%2Fep2.m3u8",
    isOfficial: false,
    boostPercent: 175,
    autoLoudness: true,
    fromUserGesture: false,
  });

  // Switch Sub -> Dub (different proxy URL, same <video> element)
  const dubState = await enhancer.sync({
    videoEl,
    sourceUrl: "/api/anime-sdk/proxy?url=https%3A%2F%2Fcdn.example.com%2Fep2-dub.m3u8",
    isOfficial: false,
    boostPercent: 175,
    autoLoudness: true,
    fromUserGesture: false,
  });

  assert.equal(ep2State.status, "active");
  assert.equal(dubState.status, "active");
  assert.equal(instances.length, 1, "Only one AudioContext created");
  assert.equal(enhancer.mediaElementSourceCreateCount, 1, "MediaElementAudioSourceNode must be created strictly once per video element");
  assert.equal(instances[0].createdSources.length, 1);
  assert.equal(enhancer.getActiveNodes().boostGain.gain.value, 1.75);

  await enhancer.dispose();
});

test("17. AudioContext suspension, autoplay restriction before gesture, and recovery are handled without silent video", async () => {
  // Case A: Autoplay policy keeps AudioContext suspended before user interaction -> must NOT capture <video>
  const blocked = createMockAudioContextClass({
    initialState: "suspended",
    keepSuspendedOnResume: true,
  });
  const blockedEnhancer = new PlayerAudioEnhancer({
    AudioContextCtor: blocked.MockAudioContext,
    pageOrigin: "http://localhost:3000",
  });
  const videoA = createMockVideoElement();

  const pendingState = await blockedEnhancer.sync({
    videoEl: videoA,
    sourceUrl: videoA.src,
    isOfficial: false,
    boostPercent: 200,
    autoLoudness: false,
    fromUserGesture: false,
  });
  assert.equal(pendingState.status, "awaiting-interaction");
  assert.equal(
    blockedEnhancer.mediaElementSourceCreateCount,
    0,
    "Must not capture <video> while AudioContext is suspended without gesture (prevents silent playback)"
  );
  await blockedEnhancer.dispose();

  // Case B: Context becomes suspended mid-session (e.g. OS interruption) and recovers via resumeIfSuspended
  const recoverable = createMockAudioContextClass({ initialState: "suspended" });
  const recEnhancer = new PlayerAudioEnhancer({
    AudioContextCtor: recoverable.MockAudioContext,
    pageOrigin: "http://localhost:3000",
  });
  const videoB = createMockVideoElement();

  const activeState = await recEnhancer.sync({
    videoEl: videoB,
    sourceUrl: videoB.src,
    isOfficial: false,
    boostPercent: 200,
    autoLoudness: false,
    fromUserGesture: true,
  });
  assert.equal(activeState.status, "active");
  assert.equal(recoverable.instances[0].resumeCalls, 1);

  // Simulate browser suspending AudioContext
  recoverable.instances[0].triggerStateChange("suspended");
  assert.equal(recEnhancer.getState().status, "suspended");

  // Recovery on play / interaction
  const recovered = await recEnhancer.resumeIfSuspended();
  assert.equal(recovered, true);
  assert.equal(recEnhancer.getState().status, "active");

  await recEnhancer.dispose();
});

test("18. Unsupported Web Audio environments and cross-origin sources never produce silent video", async () => {
  const videoEl = createMockVideoElement();

  // 1. Browser lacks AudioContext
  const noApiEnhancer = new PlayerAudioEnhancer({
    AudioContextCtor: null,
    pageOrigin: "http://localhost:3000",
  });
  const s1 = await noApiEnhancer.sync({
    videoEl,
    sourceUrl: videoEl.src,
    isOfficial: false,
    boostPercent: 200,
    autoLoudness: false,
    fromUserGesture: true,
  });
  assert.equal(s1.status, "unsupported");
  assert.equal(s1.effectiveGain, 1);
  assert.ok(s1.limitationReason);

  // 2. Official YouTube iframe
  const officialCheck = checkWebAudioSupport({
    sourceUrl: "https://www.youtube.com/embed/abc",
    isOfficial: true,
    AudioContextCtor: createMockAudioContextClass().MockAudioContext,
  });
  assert.equal(officialCheck.supported, false);
  assert.match(officialCheck.reason || "", /embedded official/i);

  // 3. Cross-origin direct URL without crossOrigin="anonymous"
  const crossOriginNoCors = checkWebAudioSupport({
    sourceUrl: "https://third-party-cdn.example.net/video.mp4",
    isOfficial: false,
    pageOrigin: "https://nayozu.app",
    videoCrossOrigin: null,
    AudioContextCtor: createMockAudioContextClass().MockAudioContext,
  });
  assert.equal(crossOriginNoCors.supported, false);

  // 4. Same-origin proxy URL is supported
  const sameOriginProxy = checkWebAudioSupport({
    sourceUrl: "/api/anime-sdk/proxy?url=https%3A%2F%2Fcdn.example.com%2Fmaster.m3u8",
    isOfficial: false,
    pageOrigin: "https://nayozu.app",
    videoCrossOrigin: "anonymous",
    AudioContextCtor: createMockAudioContextClass().MockAudioContext,
  });
  assert.equal(sameOriginProxy.supported, true);

  // 5. createMediaElementSource throws -> graceful fallback to unsupported without crashing
  const throwing = createMockAudioContextClass({ throwOnCreateSource: true });
  const throwingEnhancer = new PlayerAudioEnhancer({
    AudioContextCtor: throwing.MockAudioContext,
    pageOrigin: "http://localhost:3000",
  });
  const s5 = await throwingEnhancer.sync({
    videoEl,
    sourceUrl: videoEl.src,
    isOfficial: false,
    boostPercent: 200,
    autoLoudness: false,
    fromUserGesture: true,
  });
  assert.equal(s5.status, "unsupported");
  assert.equal(s5.effectiveGain, 1);
  await throwingEnhancer.dispose();
});

test("19. Playback preferences (quality, audio boost, Auto Loudness) sanitize, persist, and isolate guest vs signed-in accounts", () => {
  const storage = createMemoryStorage();

  // Guest persistence
  const guestPrefs = {
    preferredQuality: 720,
    audioBoostPercent: 175,
    autoLoudness: true,
    updatedAt: "2026-12-01T10:00:00.000Z",
  };
  saveLocalPlaybackPreferences(guestPrefs, "guest", storage);
  const loadedGuest = loadLocalPlaybackPreferences("guest", storage);
  assert.deepEqual(loadedGuest, guestPrefs);

  // Signed-in user does not inherit guest localStorage
  assert.equal(loadLocalPlaybackPreferences("user-123", storage), null);

  // Signed-in merge keeps newer timestamp between server and local
  const mergedNewerLocal = mergePlaybackPreferences(
    {
      preferredQuality: 1080,
      audioBoostPercent: 100,
      autoLoudness: false,
      updatedAt: "2026-12-01T09:00:00.000Z",
    },
    {
      preferredQuality: 720,
      audioBoostPercent: 200,
      autoLoudness: true,
      updatedAt: "2026-12-01T12:00:00.000Z",
    }
  );
  assert.equal(mergedNewerLocal.preferredQuality, 720);
  assert.equal(mergedNewerLocal.audioBoostPercent, 200);
  assert.equal(mergedNewerLocal.autoLoudness, true);

  // Malicious/invalid preference values sanitize to safe defaults/bounds
  const sanitized = sanitizePlaybackPreferences({
    preferredQuality: "99999p",
    audioBoostPercent: 9999,
    autoLoudness: "yes",
  });
  assert.equal(sanitized.preferredQuality, "auto");
  assert.equal(sanitized.audioBoostPercent, 300);
  assert.equal(sanitized.autoLoudness, false);
});

test("20. Audio processing nodes and AudioContext are cleaned up safely on teardown", async () => {
  const { MockAudioContext, instances } = createMockAudioContextClass();
  const enhancer = new PlayerAudioEnhancer({
    AudioContextCtor: MockAudioContext,
    pageOrigin: "http://localhost:3000",
  });
  const videoEl = createMockVideoElement();

  await enhancer.sync({
    videoEl,
    sourceUrl: videoEl.src,
    isOfficial: false,
    boostPercent: 200,
    autoLoudness: true,
    fromUserGesture: true,
  });

  const ctx = instances[0];
  await enhancer.dispose();
  // Second dispose is a safe no-op
  await enhancer.dispose();

  assert.equal(ctx.disconnectedCount, 5, "All 5 nodes (source, loudnessComp, makeupGain, boostGain, limiter) must disconnect");
  assert.equal(ctx.closeCalls, 1, "AudioContext must close cleanly once");
  assert.equal(ctx.state, "closed");
  assert.equal(enhancer.getActiveNodes().boostGain, null);
  assert.equal(enhancer.getActiveNodes().context, null);
});

// ============================================================================
// REGRESSION TESTS (21 - 25)
// ============================================================================

test("21, 22, 23, 24 & 25. Sub/Dub, HLS audio tracks, external subtitles, movie isolation, and proxy security remain intact", async () => {
  resetResolutionCacheForTests();

  // 21. Sub/Dub resolution stays intact
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/health")) {
      return new Response(
        JSON.stringify({ status: "ok", anivexaProviders: ["anizone", "reanime"] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.includes("/extract/16498")) {
      const parsed = new URL(u);
      const audio = parsed.searchParams.get("audio") || "sub";
      return new Response(
        JSON.stringify({
          anilist_id: 16498,
          title: "Attack on Titan",
          episode: 3,
          audio,
          provider: audio === "dub" ? "reanime" : "anizone",
          streams: [
            {
              url: `https://seiryuu.vid-cdn.xyz/aot/ep3/${audio}/master.m3u8`,
              type: "hls",
              quality: "auto",
            },
          ],
          subtitles:
            audio === "sub"
              ? [
                  {
                    url: "https://seiryuu.vid-cdn.xyz/aot/ep3/en.vtt",
                    label: "English",
                    language: "en",
                    format: "vtt",
                    default: true,
                  },
                ]
              : [],
          episodes: { sub: [{ number: 3, title: "A Dim Light Amid Despair" }], dub: [{ number: 3, title: "A Dim Light Amid Despair" }] },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
  };

  const subRes = await resolveAnimeStream({
    title: "Attack on Titan",
    anilistId: 16498,
    mediaFormat: "TV",
    episodeNumber: 3,
    language: "sub",
    fetchImpl: mockFetch,
  });
  const dubRes = await resolveAnimeStream({
    title: "Attack on Titan",
    anilistId: 16498,
    mediaFormat: "TV",
    episodeNumber: 3,
    language: "dub",
    fetchImpl: mockFetch,
  });
  assert.equal(subRes.success, true);
  assert.equal(subRes.language, "sub");
  assert.equal(dubRes.success, true);
  assert.equal(dubRes.language, "dub");

  // 22. HLS audio-track selection works for sub & dub
  const tracks = [
    { id: 0, lang: "ja", name: "Japanese" },
    { id: 1, lang: "en", name: "English Dub" },
  ];
  assert.equal(selectHlsAudioTrackIndex(tracks, "sub"), 0);
  assert.equal(selectHlsAudioTrackIndex(tracks, "dub"), 1);

  // 23. External subtitles normalize & parse cleanly
  const normalizedSubs = normalizeExternalSubtitleTracks(subRes.stream?.streams[0]?.subtitles);
  assert.equal(normalizedSubs.length, 1);
  assert.equal(normalizedSubs[0].languageCode, "en");
  const cues = parseSubtitleContent("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nShinzo wo Sasageyo!");
  assert.equal(cues.length, 1);
  assert.equal(cues[0].text, "Shinzo wo Sasageyo!");

  // 24. Movie playback stays isolated from episodic providers
  const movieRes = await resolveAnimeStream({
    title: "Your Name.",
    anilistId: 21519,
    mediaFormat: "MOVIE",
    fetchImpl: mockFetch,
  });
  assert.equal(movieRes.success, false);
  assert.equal(movieRes.isMovie, true);
  assert.equal(movieRes.unavailableReason, "no_authorized_movie_provider");

  // 25. Proxy HMAC signing, SSRF blocking, and restricted CORS remain strict
  const secret = "a".repeat(64);
  const signed = buildSignedProxyUrl(
    "/api/anime-sdk/proxy",
    "https://seiryuu.vid-cdn.xyz/aot/ep3/master.m3u8",
    null,
    { secret }
  );
  const parsedSigned = new URL(signed, "http://localhost:3000");
  assert.equal(
    verifyProxySignature({
      targetUrl: parsedSigned.searchParams.get("url") || "",
      hParam: parsedSigned.searchParams.get("h"),
      expParam: parsedSigned.searchParams.get("exp"),
      sig: parsedSigned.searchParams.get("sig"),
      method: "GET",
      secrets: [secret],
    }).ok,
    true
  );
  assert.equal(validateProxyTargetUrl("http://127.0.0.1:4000/secret").ok, false);
  const corsSameOrigin = buildSafeCorsHeaders("http://localhost:3000", "http://localhost:3000/api/anime-sdk/proxy");
  assert.equal(corsSameOrigin["Access-Control-Allow-Origin"], "http://localhost:3000");
  const corsEvil = buildSafeCorsHeaders("https://evil.example", "http://localhost:3000/api/anime-sdk/proxy");
  assert.equal(corsEvil["Access-Control-Allow-Origin"], undefined);
});
