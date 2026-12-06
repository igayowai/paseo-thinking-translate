import type { TranslationErrorCode, TranslationSkipReason } from "../shared/contracts.ts";
import {
  canonicalCredentialDestination,
  computeTranslationProfileFingerprint,
  defaultBaseUrlForProvider,
  defaultEnvVarForDestination,
  isLocalEndpointUrl,
  PROVIDER_PRESETS,
  providerUsesContextHint,
  type ProviderKind,
  type StreamStyle,
  type TargetLanguage,
  type TranslationMode,
  type TranslationSettingsValues,
} from "../shared/settings.ts";
import {
  collapseStrayParagraphBreaks,
  FENCE_RE,
  nextMarkdownFence,
  partitionStreamingParagraphs,
} from "../shared/text.ts";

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

export interface SegmentLookupView {
  has(key: string): boolean;
  get(key: string): CachedSegmentResult | undefined;
}

export interface CardSegmentOverlay extends SegmentLookupView {
  set(key: string, value: CachedSegmentResult, options?: { readonly cacheable?: boolean }): void;
  delete(key: string, options?: { readonly includeShared?: boolean }): void;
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

export interface ProviderDraft {
  readonly provider: ProviderKind;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKeyEnvVar: string;
  readonly timeoutMsText: string;
  readonly customPrompt: string;
}

export const DEFAULT_MIN_ACTIVE_DELTA = 80;
export const MAX_SERVER_TEXT_CHARS = 100_000;
export const MAX_TRANSLATION_SEGMENT_CHARS = 90_000;
export const MIN_LIVE_MAX_WAIT_MS = 2500;
export const MAX_CLIENT_AUTO_RETRIES = 2;

const NON_AUTO_RETRYABLE_CODES: ReadonlySet<TranslationErrorCode> = new Set([
  "not_configured",
  "auth_failed",
  "invalid_request",
  "disabled",
  "aborted",
]);

/**
 * Computes client-side automatic retry backoff delay in milliseconds for transient failures.
 * Returns `null` when the error is non-retryable, matches a permanent error code, or
 * has exhausted `MAX_CLIENT_AUTO_RETRIES`.
 */
export function computeClientAutoRetryDelay(input: {
  readonly attempt: number;
  readonly code: TranslationErrorCode;
  readonly retryable: boolean;
}): number | null {
  if (!input.retryable || NON_AUTO_RETRYABLE_CODES.has(input.code)) {
    return null;
  }
  if (
    !Number.isFinite(input.attempt) ||
    input.attempt < 0 ||
    input.attempt >= MAX_CLIENT_AUTO_RETRIES
  ) {
    return null;
  }
  if (input.code === "rate_limited") {
    return input.attempt === 0 ? 1500 : 3500;
  }
  return input.attempt === 0 ? 600 : 1800;
}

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
    customPrompt: settings.customPrompt,
    skipSameLanguage: settings.skipSameLanguage,
  };
}

/**
 * Computes a deterministic fingerprint of translation-affecting configuration,
 * delegating directly to the shared server/client canonical helper (which preserves
 * URL pathname case and matches `done.configFingerprint` verbatim).
 */
export function computeProfileFingerprint(profile: TranslationCacheProfile): string {
  return computeTranslationProfileFingerprint(profile);
}

export function buildParagraphCacheKey(
  profileFingerprint: string,
  paragraphText: string,
  contextHint?: string,
  usesContextHint = true,
): string {
  const effectiveHint = usesContextHint && contextHint ? contextHint : "";
  return effectiveHint
    ? `${profileFingerprint}\u0000${paragraphText}\u0000${effectiveHint}`
    : `${profileFingerprint}\u0000${paragraphText}`;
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

/**
 * Combines a card's unbounded local segment map with the host's shared LRU cache.
 * - Card-local results always win, preventing LRU thrash on cards with >1000 paragraphs.
 * - When `cacheEnabled` is false, reads and writes stay strictly inside `cardResults`.
 * - When `cacheable` is false (e.g. `done.complete === false`), writes stay card-local only.
 */
export function createCardSegmentOverlay(
  cardResults: Map<string, CachedSegmentResult>,
  sharedCache: Pick<ClientTranslationCache, "has" | "get" | "set" | "delete">,
  cacheEnabled: boolean,
): CardSegmentOverlay {
  return {
    has(key: string): boolean {
      if (cardResults.has(key)) return true;
      return cacheEnabled ? sharedCache.has(key) : false;
    },
    get(key: string): CachedSegmentResult | undefined {
      const own = cardResults.get(key);
      if (own !== undefined) return own;
      return cacheEnabled ? sharedCache.get(key) : undefined;
    },
    set(
      key: string,
      value: CachedSegmentResult,
      options?: { readonly cacheable?: boolean },
    ): void {
      cardResults.set(key, value);
      if (cacheEnabled && options?.cacheable !== false) {
        sharedCache.set(key, value);
      }
    },
    delete(key: string, options?: { readonly includeShared?: boolean }): void {
      cardResults.delete(key);
      if (options?.includeShared !== false) {
        sharedCache.delete(key);
      }
    },
  };
}

function splitLongProseLine(line: string, maxChars: number): string[] {
  const chunks: string[] = [];
  let remaining = line;
  while (remaining.length > maxChars) {
    let splitAt = maxChars;
    const minSearch = Math.max(1, Math.floor(maxChars * 0.7));
    for (let i = maxChars; i >= minSearch; i -= 1) {
      const ch = remaining[i - 1];
      if (ch === " " || ch === "\t" || ch === "。" || ch === "." || ch === "!" || ch === "?" || ch === "；" || ch === ";") {
        splitAt = i;
        break;
      }
    }
    const piece = remaining.slice(0, splitAt).trimEnd();
    if (piece.length > 0) {
      chunks.push(piece);
    }
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

/**
 * Splits any paragraph exceeding the server's 100,000-char limit into bounded sub-blocks
 * along line boundaries outside fenced code blocks, leaving normal paragraphs untouched.
 */
export function splitOversizedParagraphs(
  paragraphs: readonly string[],
  maxChars = MAX_TRANSLATION_SEGMENT_CHARS,
): readonly string[] {
  let hasOversized = false;
  for (const paragraph of paragraphs) {
    if (paragraph.length > MAX_SERVER_TEXT_CHARS) {
      hasOversized = true;
      break;
    }
  }
  if (!hasOversized) return paragraphs;

  const limit = Math.max(1000, Math.min(maxChars, MAX_SERVER_TEXT_CHARS));
  const output: string[] = [];

  for (const paragraph of paragraphs) {
    if (paragraph.length <= MAX_SERVER_TEXT_CHARS) {
      output.push(paragraph);
      continue;
    }

    const lines = paragraph.replace(/\r\n?/g, "\n").split("\n");
    let buffer: string[] = [];
    let bufferLen = 0;
    let fence: string | undefined;

    const flush = () => {
      const joined = buffer.join("\n").trim();
      if (joined.length > 0) {
        output.push(joined);
      }
      buffer = [];
      bufferLen = 0;
    };

    for (const line of lines) {
      const wasInFence = Boolean(fence);
      const nextFence = nextMarkdownFence(line, fence);

      // Keep fenced code blocks intact (never split mid-fence)
      if (!wasInFence && nextFence) {
        if (buffer.length > 0) {
          flush();
        }
        fence = nextFence;
        buffer.push(line);
        bufferLen = line.length;
        continue;
      }

      if (wasInFence) {
        buffer.push(line);
        bufferLen += line.length + 1;
        fence = nextFence;
        if (!fence) {
          flush();
        }
        continue;
      }

      if (line.length > limit) {
        if (buffer.length > 0) {
          flush();
        }
        for (const piece of splitLongProseLine(line, limit)) {
          output.push(piece);
        }
        continue;
      }

      const nextLen = buffer.length === 0 ? line.length : bufferLen + 1 + line.length;
      if (buffer.length > 0 && nextLen > limit) {
        flush();
      }
      buffer.push(line);
      bufferLen = buffer.length === 1 ? line.length : bufferLen + 1 + line.length;
    }

    if (buffer.length > 0) {
      flush();
    }
  }

  return output;
}

export function isFencedCodeBlockOnly(text: string): boolean {
  const lines = text.replace(/\r\n?/g, "\n").trim().split("\n");
  if (lines.length < 2) return false;
  if (!FENCE_RE.test(lines[0])) return false;
  let fence = nextMarkdownFence(lines[0], undefined);
  for (let i = 1; i < lines.length; i += 1) {
    if (!fence) return false;
    fence = nextMarkdownFence(lines[i], fence);
  }
  return fence === undefined;
}

/**
 * Normalizes blank lines for whole-text cache hits:
 * - Single-paragraph sources collapse all stray blank lines outside fences (1:1 alignment).
 * - Multi-paragraph legacy whole-text hits collapse 2+ consecutive blank lines outside fences
 *   into a single blank line while preserving code fences verbatim.
 */
export function normalizeWholeTextParagraphBreaks(
  rawText: string,
  expectedParagraphCount: number,
): string {
  if (expectedParagraphCount <= 1) {
    return collapseStrayParagraphBreaks(rawText);
  }
  const normalized = rawText.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";

  const lines = normalized.split("\n");
  const out: string[] = [];
  let fence: string | undefined;
  let prevBlank = false;

  for (const line of lines) {
    const insideFence = Boolean(fence);
    fence = nextMarkdownFence(line, fence);
    if (insideFence || fence) {
      out.push(line);
      prevBlank = false;
      continue;
    }
    if (!line.trim()) {
      if (!prevBlank && out.length > 0) {
        out.push("");
        prevBlank = true;
      }
      continue;
    }
    out.push(line);
    prevBlank = false;
  }

  while (out.length > 0 && out[out.length - 1] === "") {
    out.pop();
  }
  return out.join("\n").trim();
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
  if (input.trimmedText.length > MAX_SERVER_TEXT_CHARS) {
    return false;
  }
  return input.paragraphCount <= 1 && !input.hasIncrementalHistory;
}

export function selectParagraphsToDispatch(input: {
  readonly missingIndices: readonly number[];
  readonly completedKeys: readonly string[];
  readonly inFlightKeys: Pick<ReadonlySet<KeyString>, "has" | "size">;
  readonly failedKeys: Pick<ReadonlySet<KeyString>, "has">;
  readonly maxInFlight: number;
  readonly allowedKeys?: Pick<ReadonlySet<KeyString>, "has"> | null;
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
    if (input.allowedKeys && !input.allowedKeys.has(key)) {
      continue;
    }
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
  if (activeText.length > MAX_SERVER_TEXT_CHARS) return false;
  if (activeCached) return false;
  if (lastRequestedLength <= 0) return true;
  return Math.abs(activeText.length - lastRequestedLength) >= minDelta;
}

/**
 * Computes the next live-tail debounce delay capped by `max(debounceMs * 2, 2500ms)`
 * from the first unsent change so continuous token generation never starves live updates.
 */
export function computeLiveTailDebounceDelay(input: {
  readonly debounceMs: number;
  readonly nowMs: number;
  readonly firstDirtyAtMs: number;
}): number {
  const debounceMs = Math.max(0, input.debounceMs);
  const maxWaitMs = Math.max(debounceMs * 2, MIN_LIVE_MAX_WAIT_MS);
  const elapsed = Math.max(0, input.nowMs - input.firstDirtyAtMs);
  const remaining = Math.max(0, maxWaitMs - elapsed);
  return Math.min(debounceMs, remaining);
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
  readonly cache: Pick<SegmentLookupView, "has">;
  readonly lastRequestedActiveLength: number;
  readonly mode: TranslationMode;
  readonly manualRequested: boolean;
  readonly streamWhileThinking: boolean;
  readonly streamStyle?: StreamStyle;
  readonly isExpanded?: boolean;
  readonly translateCollapsed?: boolean;
  readonly minActiveDelta?: number;
  readonly provider?: ProviderKind;
  readonly model?: string;
  readonly usesContextHint?: boolean;
  readonly partitions?: {
    readonly completed: readonly string[];
    readonly active: string | null;
  };
}): IncrementalTranslationPlan {
  const basePartitions =
    input.partitions ?? partitionStreamingParagraphs(input.rawText, input.phase);
  const completed = splitOversizedParagraphs(basePartitions.completed);
  const active = basePartitions.active;

  const usesContextHint =
    input.usesContextHint ??
    (input.provider !== undefined && input.model !== undefined
      ? providerUsesContextHint(input.provider, input.model)
      : true);

  const completedKeys = completed.map((paragraph, index) =>
    buildParagraphCacheKey(
      input.profileFingerprint,
      paragraph,
      buildContextHint(completed, index),
      usesContextHint,
    ),
  );
  const activeKey = active
    ? buildParagraphCacheKey(
        input.profileFingerprint,
        active,
        buildContextHint(completed, completed.length),
        usesContextHint,
      )
    : null;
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
 * Plans whether a retry should only re-translate failed paragraphs (preserving already-succeeded
 * segments without wasting tokens) or force-refresh the whole card.
 */
export function planRetryAction(input: {
  readonly completedKeys: readonly string[];
  readonly cache: Pick<SegmentLookupView, "has">;
  readonly failedKeys: Pick<ReadonlySet<KeyString>, "has">;
}): {
  readonly mode: "partial" | "full";
  readonly retryKeys: readonly string[];
} {
  const failedCompletedKeys: string[] = [];
  let succeededCount = 0;
  for (const key of input.completedKeys) {
    if (input.cache.has(key)) {
      succeededCount += 1;
    } else if (input.failedKeys.has(key)) {
      failedCompletedKeys.push(key);
    }
  }
  if (failedCompletedKeys.length > 0 && succeededCount > 0) {
    return {
      mode: "partial",
      retryKeys: failedCompletedKeys,
    };
  }
  return {
    mode: "full",
    retryKeys: input.completedKeys,
  };
}

interface ResolvedSlot {
  readonly kind: "translated" | "missing";
  readonly text: string;
  readonly skipped: boolean;
  readonly fromCache: boolean;
}

/**
 * Joins locked completed paragraph translations with live streaming deltas, tail fallbacks,
 * and in-place source fallbacks so output stays strictly 1:1 aligned with source paragraphs:
 * 1. Single-paragraph integrity: collapses stray blank lines outside code fences in every slot.
 * 2. In-place source fallback: once at least one slot has translated/live output, any queued,
 *    in-flight, failed, or live-untranslated slot falls back in place to its source paragraph,
 *    eliminating dropped paragraphs, Vivid step misnumbering, and 15->1 height collapse.
 * 3. Cross-paragraph non-duplication: live/fallback tail text only attaches when
 *    `liveActiveParagraphIndex` matches the active (or finalizing final) slot.
 * 4. Monotonic non-shrinking display: when refreshing an active tail that already has a fallback,
 *    keeps showing the fallback until the new live text is at least as long.
 */
export function assembleDisplayTranslation(input: {
  readonly completed?: readonly string[];
  readonly active?: string | null;
  readonly completedKeys: readonly string[];
  readonly activeKey: string | null;
  readonly cache: Pick<SegmentLookupView, "get">;
  readonly liveCompletedByKey: ReadonlyMap<string, string>;
  readonly liveActiveText: string;
  readonly activeFallbackText: string;
  readonly liveActiveParagraphIndex?: number | null;
  readonly inFlightCompletedKeys?: Pick<ReadonlySet<KeyString>, "has">;
}): AssembledTranslation {
  const slots: ResolvedSlot[] = [];
  let hasAnyTranslation = false;

  const liveTrimmed = input.liveActiveText.trim();
  const fallbackTrimmed = input.activeFallbackText.trim();

  for (let i = 0; i < input.completedKeys.length; i += 1) {
    const key = input.completedKeys[i];
    const cached = input.cache.get(key);
    if (cached) {
      const normalized = collapseStrayParagraphBreaks(cached.translatedText);
      if (normalized) {
        slots.push({
          kind: "translated",
          text: normalized,
          skipped: cached.skipped,
          fromCache: cached.fromCache,
        });
        hasAnyTranslation = true;
        continue;
      }
    }

    const live = input.liveCompletedByKey.get(key);
    if (live) {
      const normalized = collapseStrayParagraphBreaks(live);
      if (normalized) {
        slots.push({
          kind: "translated",
          text: normalized,
          skipped: false,
          fromCache: false,
        });
        hasAnyTranslation = true;
        continue;
      }
    }

    // When transitioning from streaming -> complete, reuse the tail fallback in-place
    // only if it belongs to the exact final paragraph now waiting to complete.
    if (
      !input.activeKey &&
      i === input.completedKeys.length - 1 &&
      fallbackTrimmed.length > 0 &&
      (input.liveActiveParagraphIndex === undefined || input.liveActiveParagraphIndex === i)
    ) {
      const normalized = collapseStrayParagraphBreaks(input.activeFallbackText);
      if (normalized) {
        slots.push({
          kind: "translated",
          text: normalized,
          skipped: false,
          fromCache: false,
        });
        hasAnyTranslation = true;
        continue;
      }
    }

    const sourceFallback = input.completed?.[i]
      ? collapseStrayParagraphBreaks(input.completed[i])
      : "";
    slots.push({
      kind: "missing",
      text: sourceFallback,
      skipped: false,
      fromCache: false,
    });
  }

  const hasActiveSlot =
    input.activeKey !== null || (input.active !== undefined && input.active !== null && input.active.trim().length > 0);

  if (hasActiveSlot) {
    let resolvedActive: ResolvedSlot | null = null;
    const cachedActive = input.activeKey ? input.cache.get(input.activeKey) : undefined;
    if (cachedActive) {
      const normalized = collapseStrayParagraphBreaks(cachedActive.translatedText);
      if (normalized) {
        resolvedActive = {
          kind: "translated",
          text: normalized,
          skipped: cachedActive.skipped,
          fromCache: cachedActive.fromCache,
        };
      }
    }

    if (!resolvedActive) {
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
          const normalized = collapseStrayParagraphBreaks(chosenTail);
          if (normalized) {
            resolvedActive = {
              kind: "translated",
              text: normalized,
              skipped: false,
              fromCache: false,
            };
          }
        }
      }
    }

    if (resolvedActive) {
      slots.push(resolvedActive);
      hasAnyTranslation = true;
    } else {
      const activeSourceFallback = input.active
        ? collapseStrayParagraphBreaks(input.active)
        : "";
      slots.push({
        kind: "missing",
        text: activeSourceFallback,
        skipped: false,
        fromCache: false,
      });
    }
  }

  if (!hasAnyTranslation) {
    return {
      text: "",
      hasAnyTranslation: false,
      allSkipped: false,
      allFromCache: false,
    };
  }

  const pieces: string[] = [];
  let allSkipped = true;
  let allFromCache = true;
  let countedPieces = 0;

  for (const slot of slots) {
    if (!slot.text) continue;
    pieces.push(slot.text);
    countedPieces += 1;
    if (slot.kind !== "translated") {
      allSkipped = false;
      allFromCache = false;
    } else {
      if (!slot.skipped) allSkipped = false;
      if (!slot.fromCache) allFromCache = false;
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
 * Resolves whether an API key is required, preferring the server's authoritative
 * `CredentialStatus.keyRequired` and falling back to local endpoint detection when absent.
 */
export function resolveCredentialKeyRequired(input: {
  readonly provider: ProviderKind;
  readonly baseUrl: string;
  readonly keyRequiredFromServer?: boolean;
}): boolean {
  if (typeof input.keyRequiredFromServer === "boolean") {
    return input.keyRequiredFromServer;
  }
  return !isEndpointKeyless(input.provider, input.baseUrl);
}

export function buildProviderDraft(values: TranslationSettingsValues): ProviderDraft {
  return {
    provider: values.provider,
    baseUrl: values.baseUrl,
    model: values.model,
    apiKeyEnvVar: values.apiKeyEnvVar,
    timeoutMsText: String(values.timeoutMs),
    customPrompt: values.customPrompt,
  };
}

export function areProviderDraftsEqual(left: ProviderDraft, right: ProviderDraft): boolean {
  return (
    left.provider === right.provider &&
    left.baseUrl.trim() === right.baseUrl.trim() &&
    left.model.trim() === right.model.trim() &&
    left.apiKeyEnvVar.trim() === right.apiKeyEnvVar.trim() &&
    left.timeoutMsText.trim() === right.timeoutMsText.trim() &&
    left.customPrompt === right.customPrompt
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
