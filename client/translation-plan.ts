import type { TranslationSkipReason } from "../shared/contracts.ts";
import {
  canonicalCredentialDestination,
  defaultBaseUrlForProvider,
  defaultEnvVarForDestination,
  isLocalEndpointUrl,
  PROVIDER_PRESETS,
  type ProviderKind,
  type StreamStyle,
  type TargetLanguage,
  type TranslationMode,
  type TranslationSettingsValues,
} from "../shared/settings.ts";
import { collapseStrayParagraphBreaks, partitionStreamingParagraphs } from "../shared/text.ts";

type KeyString = string;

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

export const DEFAULT_MIN_ACTIVE_DELTA = 80;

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

/**
 * Strict upstream translation gate: when a card is collapsed and `translateCollapsed` is false,
 * upstream translation API calls are forbidden (only zero-cost local cache lookup is allowed).
 */
export function shouldAllowUpstreamTranslation(input: {
  readonly mode: TranslationMode;
  readonly manualRequested: boolean;
  readonly isExpanded: boolean;
  readonly translateCollapsed: boolean;
}): boolean {
  if (!input.isExpanded && !input.translateCollapsed) {
    return false;
  }
  return input.mode === "auto" || input.manualRequested;
}

export function shouldUseWholeTextPath(input: {
  readonly phase: "streaming" | "complete";
  readonly trimmedText: string;
  readonly paragraphCount: number;
  readonly hasWholeCacheHit: boolean;
  readonly hasIncrementalHistory: boolean;
}): boolean {
  if (input.phase !== "complete" || input.trimmedText.length === 0) {
    return false;
  }
  if (input.hasWholeCacheHit) {
    return true;
  }
  return input.paragraphCount <= 1 && !input.hasIncrementalHistory;
}

export function selectParagraphsToDispatch(input: {
  readonly missingIndices: readonly number[];
  readonly completedKeys: readonly string[];
  readonly inFlightKeys: Pick<ReadonlySet<KeyString>, "has" | "size">;
  readonly failedKeys: Pick<ReadonlySet<KeyString>, "has">;
  readonly maxInFlight: number;
}): number[] {
  const budget = Math.max(0, Math.max(1, input.maxInFlight) - input.inFlightKeys.size);
  if (budget === 0 || input.missingIndices.length === 0) {
    return [];
  }

  const ordered = [...input.missingIndices].sort((a, b) => a - b);
  const selected: number[] = [];
  const selectedKeys = new Set<KeyString>();
  for (const index of ordered) {
    if (selected.length >= budget) break;
    const key = input.completedKeys[index];
    if (!key) continue;
    if (
      input.inFlightKeys.has(key) ||
      input.failedKeys.has(key) ||
      selectedKeys.has(key)
    ) {
      continue;
    }
    selectedKeys.add(key);
    selected.push(index);
  }
  return selected;
}

export function chunkCacheLookupItems<T>(items: readonly T[], chunkSize = 64): T[][] {
  if (items.length === 0) return [];
  const size = Math.max(1, Math.floor(chunkSize));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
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

/**
 * Resolves the effective streaming presentation style while staying backward-compatible
 * with older saved settings where `streamWhileThinking: false` disabled mid-thought updates.
 */
export function resolveEffectiveStreamStyle(
  settings: Pick<TranslationSettingsValues, "streamStyle" | "streamWhileThinking">,
): StreamStyle {
  if (settings.streamStyle === "live" && settings.streamWhileThinking) {
    return "live";
  }
  if (settings.streamStyle === "complete" || !settings.streamWhileThinking) {
    return "complete";
  }
  return "paragraph";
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
  readonly streamStyle?: StreamStyle;
  readonly isExpanded?: boolean;
  readonly translateCollapsed?: boolean;
  readonly minActiveDelta?: number;
}): IncrementalTranslationPlan {
  const { completed, active } = partitionStreamingParagraphs(input.rawText, input.phase);
  const completedKeys = completed.map((paragraph) =>
    buildParagraphCacheKey(input.profileFingerprint, paragraph),
  );
  const activeKey = active ? buildParagraphCacheKey(input.profileFingerprint, active) : null;
  const activeCached = activeKey !== null && input.cache.has(activeKey);

  const allowTranslate = shouldAllowUpstreamTranslation({
    mode: input.mode,
    manualRequested: input.manualRequested,
    isExpanded: input.isExpanded ?? true,
    translateCollapsed: input.translateCollapsed ?? false,
  });
  const effectiveStyle = resolveEffectiveStreamStyle({
    streamStyle: input.streamStyle ?? "paragraph",
    streamWhileThinking: input.streamWhileThinking,
  });
  const allowCompletedNow =
    input.phase === "complete" || (input.phase === "streaming" && effectiveStyle !== "complete");

  const missingCompletedIndices: number[] = [];
  if (allowTranslate && allowCompletedNow) {
    for (let i = 0; i < completedKeys.length; i += 1) {
      if (!input.cache.has(completedKeys[i])) {
        missingCompletedIndices.push(i);
      }
    }
  }

  const shouldTranslateActive =
    allowTranslate &&
    input.phase === "streaming" &&
    effectiveStyle === "live" &&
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
 * Joins locked completed paragraph translations with live streaming deltas and tail fallbacks.
 * Enforces four invariants:
 * 1. Single-paragraph integrity: collapses stray blank lines outside code fences in each segment
 *    so joined output stays strictly 1:1 with source reasoning paragraphs/steps.
 * 2. In-order prefix gating: if an earlier completed paragraph is still in flight, stops before
 *    emitting later paragraphs so step numbers never jump out of order.
 * 3. Cross-paragraph non-duplication: live/fallback tail text is only attached when
 *    `liveActiveParagraphIndex` matches the active paragraph slot (or the finalizing tail slot).
 * 4. Monotonic non-shrinking display: when refreshing a tail that already has a fallback,
 *    keep showing the fallback until the new live text is at least as long.
 */
export function assembleDisplayTranslation(input: {
  readonly completedKeys: readonly string[];
  readonly activeKey: string | null;
  readonly cache: Pick<ClientTranslationCache, "get">;
  readonly liveCompletedByKey: ReadonlyMap<string, string>;
  readonly liveActiveText: string;
  readonly activeFallbackText: string;
  readonly liveActiveParagraphIndex?: number | null;
  readonly inFlightCompletedKeys?: Pick<ReadonlySet<KeyString>, "has">;
}): AssembledTranslation {
  const pieces: string[] = [];
  let hasAnyTranslation = false;
  let allSkipped = true;
  let allFromCache = true;
  let countedPieces = 0;

  const pushPiece = (rawText: string, skipped: boolean, fromCache: boolean): boolean => {
    const normalized = collapseStrayParagraphBreaks(rawText);
    if (!normalized) return false;
    pieces.push(normalized);
    hasAnyTranslation = true;
    countedPieces += 1;
    if (!skipped) allSkipped = false;
    if (!fromCache) allFromCache = false;
    return true;
  };

  let blockedByInFlight = false;

  for (const key of input.completedKeys) {
    const cached = input.cache.get(key);
    if (cached) {
      pushPiece(cached.translatedText, cached.skipped, cached.fromCache);
      continue;
    }
    const live = input.liveCompletedByKey.get(key);
    if (live && pushPiece(live, false, false)) {
      continue;
    }
    if (input.inFlightCompletedKeys?.has(key)) {
      blockedByInFlight = true;
      break;
    }
  }

  const liveTrimmed = input.liveActiveText.trim();
  const fallbackTrimmed = input.activeFallbackText.trim();

  if (!blockedByInFlight) {
    if (input.activeKey) {
      const cachedActive = input.cache.get(input.activeKey);
      if (cachedActive) {
        pushPiece(cachedActive.translatedText, cachedActive.skipped, cachedActive.fromCache);
      } else {
        const indexMatchesActiveSlot =
          input.liveActiveParagraphIndex === undefined ||
          input.liveActiveParagraphIndex === input.completedKeys.length;
        if (indexMatchesActiveSlot) {
          let chosenTail = "";
          if (liveTrimmed.length > 0 && fallbackTrimmed.length > 0) {
            chosenTail =
              input.liveActiveText.length >= input.activeFallbackText.length
                ? input.liveActiveText
                : input.activeFallbackText;
          } else if (liveTrimmed.length > 0) {
            chosenTail = input.liveActiveText;
          } else if (fallbackTrimmed.length > 0) {
            chosenTail = input.activeFallbackText;
          }

          if (chosenTail.trim().length > 0) {
            pushPiece(chosenTail, false, false);
          }
        }
      }
    } else if (
      input.completedKeys.length > 0 &&
      pieces.length < input.completedKeys.length &&
      fallbackTrimmed.length > 0
    ) {
      // When transitioning from streaming -> complete, only reuse the tail fallback
      // if it belongs to the exact final paragraph now waiting to complete.
      const indexMatchesFinalSlot =
        input.liveActiveParagraphIndex === undefined ||
        input.liveActiveParagraphIndex === input.completedKeys.length - 1;
      if (indexMatchesFinalSlot) {
        pushPiece(input.activeFallbackText, false, false);
      }
    }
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

/**
 * Mirrors server-side keyless endpoint rules: only google-free or a local openai-compatible
 * endpoint can run without an API key.
 */
export function isEndpointKeyless(provider: ProviderKind, baseUrl: string): boolean {
  return (
    provider === "google-free" ||
    (provider === "openai-compatible" && isLocalEndpointUrl(baseUrl))
  );
}

/**
 * Prevents carrying a stale preset default environment variable name (such as OPENAI_API_KEY)
 * across to an unrelated custom endpoint when editing Base URL or switching Provider.
 */
export function resolveApiKeyEnvVarForEndpointChange(input: {
  readonly currentEnvVar: string;
  readonly nextProvider: ProviderKind;
  readonly nextBaseUrl: string;
  readonly fillPresetDefault?: boolean;
}): string {
  if (input.nextProvider === "google-free") {
    return "";
  }

  const effectiveUrl = input.nextBaseUrl.trim() || defaultBaseUrlForProvider(input.nextProvider);
  const nextDestination = canonicalCredentialDestination(input.nextProvider, effectiveUrl);
  const nextPresetEnvVar = defaultEnvVarForDestination(input.nextProvider, effectiveUrl);
  const trimmedEnvVar = input.currentEnvVar.trim();

  if (!trimmedEnvVar) {
    return input.fillPresetDefault && nextPresetEnvVar ? nextPresetEnvVar : "";
  }

  const matchedPreset = PROVIDER_PRESETS.find((preset) => preset.apiKeyEnvVar === trimmedEnvVar);
  if (!matchedPreset) {
    return input.currentEnvVar;
  }

  const presetDestination = canonicalCredentialDestination(
    matchedPreset.provider,
    matchedPreset.baseUrl,
  );
  if (nextDestination && nextDestination === presetDestination) {
    return trimmedEnvVar;
  }

  if (input.fillPresetDefault && nextPresetEnvVar) {
    return nextPresetEnvVar;
  }

  return "";
}
