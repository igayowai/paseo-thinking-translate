import type { TranslationSkipReason } from "../shared/contracts.ts";
import type {
  ProviderKind,
  TargetLanguage,
  TranslationMode,
  TranslationSettingsValues,
} from "../shared/settings.ts";
import { partitionStreamingParagraphs } from "../shared/text.ts";

export interface TranslationCacheProfile {
  readonly targetLanguage: TargetLanguage;
  readonly provider: ProviderKind;
  readonly baseUrl: string;
  readonly model: string;
  readonly customPrompt: string;
  readonly skipSameLanguage: boolean;
}

export interface CachedSegmentResult {
  readonly translatedText: string;
  readonly skipped: boolean;
  readonly skipReason?: TranslationSkipReason;
  readonly fromCache: boolean;
  readonly detectedLanguage?: string;
}

export interface IncrementalTranslationPlan {
  readonly completed: readonly string[];
  readonly active: string | null;
  readonly completedKeys: readonly string[];
  readonly missingCompletedIndices: readonly number[];
  readonly activeKey: string | null;
  readonly activeCached: boolean;
  readonly shouldTranslateActive: boolean;
  readonly allCompletedCached: boolean;
}

export interface AssembledTranslation {
  readonly text: string;
  readonly hasAnyTranslation: boolean;
  readonly allSkipped: boolean;
  readonly allFromCache: boolean;
}

export const DEFAULT_MIN_ACTIVE_DELTA = 24;

function fnv1a32(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export function extractCacheProfile(
  settings: Pick<
    TranslationSettingsValues,
    "targetLanguage" | "provider" | "baseUrl" | "model" | "customPrompt" | "skipSameLanguage"
  >,
): TranslationCacheProfile {
  return {
    targetLanguage: settings.targetLanguage,
    provider: settings.provider,
    baseUrl: settings.baseUrl.trim(),
    model: settings.model.trim(),
    customPrompt: settings.customPrompt.trim(),
    skipSameLanguage: settings.skipSameLanguage,
  };
}

/**
 * Computes a deterministic fingerprint of translation-affecting configuration.
 * Changing target language, provider, endpoint, model, custom prompt, or skip setting
 * invalidates client-side segment caches automatically.
 */
export function computeProfileFingerprint(profile: TranslationCacheProfile): string {
  const promptDigest = profile.customPrompt ? fnv1a32(profile.customPrompt) : "0";
  return [
    profile.targetLanguage,
    profile.provider,
    profile.baseUrl.trim().toLowerCase(),
    profile.model.trim(),
    promptDigest,
    profile.skipSameLanguage ? "1" : "0",
  ].join("|");
}

export function buildParagraphCacheKey(profileFingerprint: string, paragraphText: string): string {
  return `${profileFingerprint}\u0000${paragraphText}`;
}

export function buildSegmentKey(profileFingerprint: string, index: number, text: string): string {
  return `${fnv1a32(profileFingerprint)}:${index}:${fnv1a32(text)}:${text.length}`;
}

/**
 * Bounded LRU-like in-memory cache for translated reasoning paragraphs on the client.
 */
export class ClientTranslationCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CachedSegmentResult>();

  constructor(maxEntries = 500) {
    this.maxEntries = Math.max(16, maxEntries);
  }

  get size(): number {
    return this.entries.size;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string): CachedSegmentResult | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: string, value: CachedSegmentResult): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, value);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

export function buildContextHint(
  completed: readonly string[],
  targetIndex: number,
  maxLength = 240,
): string | undefined {
  if (targetIndex <= 0) return undefined;
  const previous = completed[targetIndex - 1]?.trim();
  if (!previous) return undefined;
  if (previous.length <= maxLength) return previous;
  return previous.slice(previous.length - maxLength).trimStart();
}

export function shouldTriggerActiveTailTranslation(input: {
  readonly activeText: string | null;
  readonly activeCached: boolean;
  readonly lastRequestedLength: number;
  readonly minDelta?: number;
}): boolean {
  const { activeText, activeCached, lastRequestedLength } = input;
  const minDelta = input.minDelta ?? DEFAULT_MIN_ACTIVE_DELTA;
  if (!activeText || !activeText.trim()) return false;
  if (activeCached) return false;
  if (lastRequestedLength <= 0) return true;
  return Math.abs(activeText.length - lastRequestedLength) >= minDelta;
}

export function planIncrementalTranslation(input: {
  readonly rawText: string;
  readonly phase: "streaming" | "complete";
  readonly profileFingerprint: string;
  readonly cache: Pick<ClientTranslationCache, "has">;
  readonly lastRequestedActiveLength: number;
  readonly mode: TranslationMode;
  readonly manualRequested: boolean;
  readonly streamWhileThinking: boolean;
  readonly minActiveDelta?: number;
}): IncrementalTranslationPlan {
  const { completed, active } = partitionStreamingParagraphs(input.rawText, input.phase);
  const completedKeys = completed.map((paragraph) =>
    buildParagraphCacheKey(input.profileFingerprint, paragraph),
  );
  const activeKey = active ? buildParagraphCacheKey(input.profileFingerprint, active) : null;
  const activeCached = activeKey !== null && input.cache.has(activeKey);

  const allowTranslate =
    input.mode === "auto" || input.manualRequested;
  const allowStreamingNow =
    input.phase === "complete" || (input.phase === "streaming" && input.streamWhileThinking);

  const missingCompletedIndices: number[] = [];
  if (allowTranslate && allowStreamingNow) {
    for (let i = 0; i < completedKeys.length; i += 1) {
      if (!input.cache.has(completedKeys[i])) {
        missingCompletedIndices.push(i);
      }
    }
  }

  const shouldTranslateActive =
    allowTranslate &&
    input.phase === "streaming" &&
    input.streamWhileThinking &&
    shouldTriggerActiveTailTranslation({
      activeText: active,
      activeCached,
      lastRequestedLength: input.lastRequestedActiveLength,
      minDelta: input.minActiveDelta,
    });

  return {
    completed,
    active,
    completedKeys,
    missingCompletedIndices,
    activeKey,
    activeCached,
    shouldTranslateActive,
    allCompletedCached: completedKeys.every((key) => input.cache.has(key)),
  };
}

/**
 * Joins locked completed paragraph translations with live streaming deltas and tail fallbacks
 * so rendered text advances monotonically without flickering back to blank.
 */
export function assembleDisplayTranslation(input: {
  readonly completedKeys: readonly string[];
  readonly activeKey: string | null;
  readonly cache: Pick<ClientTranslationCache, "get">;
  readonly liveCompletedByKey: ReadonlyMap<string, string>;
  readonly liveActiveText: string;
  readonly activeFallbackText: string;
}): AssembledTranslation {
  const pieces: string[] = [];
  let hasAnyTranslation = false;
  let allSkipped = true;
  let allFromCache = true;
  let countedPieces = 0;

  for (const key of input.completedKeys) {
    const cached = input.cache.get(key);
    if (cached) {
      pieces.push(cached.translatedText);
      hasAnyTranslation = true;
      countedPieces += 1;
      if (!cached.skipped) allSkipped = false;
      if (!cached.fromCache) allFromCache = false;
      continue;
    }
    const live = input.liveCompletedByKey.get(key);
    if (live && live.trim().length > 0) {
      pieces.push(live);
      hasAnyTranslation = true;
      countedPieces += 1;
      allSkipped = false;
      allFromCache = false;
    }
  }

  if (input.activeKey) {
    const cachedActive = input.cache.get(input.activeKey);
    if (cachedActive) {
      pieces.push(cachedActive.translatedText);
      hasAnyTranslation = true;
      countedPieces += 1;
      if (!cachedActive.skipped) allSkipped = false;
      if (!cachedActive.fromCache) allFromCache = false;
    } else if (input.liveActiveText.trim().length > 0) {
      pieces.push(input.liveActiveText);
      hasAnyTranslation = true;
      countedPieces += 1;
      allSkipped = false;
      allFromCache = false;
    } else if (input.activeFallbackText.trim().length > 0) {
      pieces.push(input.activeFallbackText);
      hasAnyTranslation = true;
      countedPieces += 1;
      allSkipped = false;
      allFromCache = false;
    }
  } else if (
    input.completedKeys.length > 0 &&
    pieces.length < input.completedKeys.length &&
    input.activeFallbackText.trim().length > 0
  ) {
    // When transitioning from streaming -> complete, preserve the last tail translation
    // while the final paragraph finishes translating.
    pieces.push(input.activeFallbackText);
    hasAnyTranslation = true;
    countedPieces += 1;
    allSkipped = false;
    allFromCache = false;
  }

  return {
    text: pieces.join("\n\n"),
    hasAnyTranslation,
    allSkipped: countedPieces > 0 && allSkipped,
    allFromCache: countedPieces > 0 && allFromCache,
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

export function computeCacheHitRate(hits: number, misses: number): number | null {
  const total = hits + misses;
  if (total <= 0) return null;
  return Math.round((hits / total) * 100);
}
