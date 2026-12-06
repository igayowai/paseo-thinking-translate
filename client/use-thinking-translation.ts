import type { PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  translationLookupCacheRpc,
  translationStreamSubscription,
  type TranslationErrorCode,
  type TranslationStreamEvent,
} from "../shared/contracts.ts";
import {
  providerUsesContextHint,
  type TranslationSettingsValues,
} from "../shared/settings.ts";
import { partitionStreamingParagraphs } from "../shared/text.ts";
import { useClientRuntime } from "./runtime-context.tsx";
import { defaultSettingsStore } from "./settings-store.ts";
import {
  assembleDisplayTranslation,
  buildContextHint,
  buildParagraphCacheKey,
  buildSegmentKey,
  chunkCacheLookupItems,
  computeClientAutoRetryDelay,
  computeLiveTailDebounceDelay,
  computeProfileFingerprint,
  createCardSegmentOverlay,
  extractCacheProfile,
  isFencedCodeBlockOnly,
  MAX_SERVER_TEXT_CHARS,
  normalizeWholeTextParagraphBreaks,
  planIncrementalTranslation,
  planRetryAction,
  resolveEffectiveStreamStyle,
  selectParagraphsToDispatch,
  shouldAllowUpstreamTranslation,
  shouldUseWholeTextPath,
  splitOversizedParagraphs,
  type CachedSegmentResult,
} from "./translation-plan.ts";

export type ThinkingTranslationStatus =
  | "idle"
  | "checking_cache"
  | "translating"
  | "streaming"
  | "done"
  | "skipped"
  | "error";

export interface ThinkingTranslationError {
  readonly code: TranslationErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly statusCode?: number;
}

export interface UseThinkingTranslationInput {
  readonly text: string;
  readonly phase: "streaming" | "complete";
  readonly settings: TranslationSettingsValues;
  readonly isExpanded: boolean;
}

export interface UseThinkingTranslationResult {
  readonly status: ThinkingTranslationStatus;
  readonly translatedText: string;
  readonly hasTranslation: boolean;
  readonly skipped: boolean;
  readonly fromCache: boolean;
  readonly error: ThinkingTranslationError | null;
  readonly progress?: { readonly completed: number; readonly total: number } | null;
  readonly untranslatedCount: number;
  readonly failedCount: number;
  readonly translateNow: () => void;
  readonly retry: () => void;
}

interface ActiveSubscriptionEntry {
  readonly handle: PluginSubscriptionHandle;
  readonly controller: AbortController;
}

type KeyString = string;
type NullableKey = KeyString | null;
type NullableNumber = number | null;
type NullableError = ThinkingTranslationError | null;
type SetTimeoutFn = typeof setTimeout;
type TimerHandle = ReturnType<SetTimeoutFn>;
type NullableTimer = TimerHandle | null;
type NullableSub = ActiveSubscriptionEntry | null;

const DELTA_FLUSH_INTERVAL_MS = 380;
const SENTENCE_BOUNDARY_MIN_INTERVAL_MS = 180;
const SENTENCE_BOUNDARY_RE = /[。！？.!?\n]$/;

export function clearClientTranslationCache(): void {
  defaultSettingsStore.clientSegmentCache.clear();
}

function releaseEntry(entry: NullableSub): void {
  if (!entry) return;
  entry.controller.abort();
  void entry.handle.release().catch(() => {});
}

export function useThinkingTranslation({
  text,
  phase,
  settings,
  isExpanded,
}: UseThinkingTranslationInput): UseThinkingTranslationResult {
  const runtime = useClientRuntime();
  const sharedSegmentCache = runtime.settingsStore.clientSegmentCache;

  const profileFingerprint = useMemo(
    () => computeProfileFingerprint(extractCacheProfile(settings)),
    [
      settings.targetLanguage,
      settings.provider,
      settings.baseUrl,
      settings.model,
      settings.customPrompt,
      settings.skipSameLanguage,
    ],
  );

  const usesContextHint = useMemo(
    () => providerUsesContextHint(settings.provider, settings.model),
    [settings.provider, settings.model],
  );

  const trimmedText = text.trim();
  const [renderTick, setRenderTick] = useState(0);
  const [queueTick, setQueueTick] = useState(0);
  const [manualRequested, setManualRequested] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [checkingCache, setCheckingCache] = useState(false);
  const [error, setError] = useState<NullableError>(null);

  const lastDeltaFlushAtRef = useRef(0);
  const deltaFlushTimerRef = useRef<NullableTimer>(null);

  const bumpNow = useCallback(() => {
    if (deltaFlushTimerRef.current !== null) {
      clearTimeout(deltaFlushTimerRef.current);
      deltaFlushTimerRef.current = null;
    }
    lastDeltaFlushAtRef.current = Date.now();
    setRenderTick((value) => value + 1);
  }, []);

  const scheduleThrottledBump = useCallback((latestText?: KeyString) => {
    const now = Date.now();
    const elapsed = now - lastDeltaFlushAtRef.current;
    const hitSentenceBoundary =
      latestText !== undefined && SENTENCE_BOUNDARY_RE.test(latestText);
    const minInterval = hitSentenceBoundary
      ? SENTENCE_BOUNDARY_MIN_INTERVAL_MS
      : DELTA_FLUSH_INTERVAL_MS;

    if (elapsed >= minInterval) {
      if (deltaFlushTimerRef.current !== null) {
        clearTimeout(deltaFlushTimerRef.current);
        deltaFlushTimerRef.current = null;
      }
      lastDeltaFlushAtRef.current = now;
      setRenderTick((value) => value + 1);
      return;
    }

    if (deltaFlushTimerRef.current === null) {
      deltaFlushTimerRef.current = setTimeout(() => {
        deltaFlushTimerRef.current = null;
        lastDeltaFlushAtRef.current = Date.now();
        setRenderTick((value) => value + 1);
      }, Math.max(40, DELTA_FLUSH_INTERVAL_MS - elapsed));
    }
  }, []);

  // Track lifecycle across renders without stale closures
  const mountedRef = useRef(true);
  const profileFingerprintRef = useRef(profileFingerprint);
  profileFingerprintRef.current = profileFingerprint;

  // Card-local segment store: unaffected by shared LRU eviction (>1000 paragraphs)
  // and keeps cacheEnabled=false isolated from shared clientSegmentCache.
  const cardResultsRef = useRef(new Map<KeyString, CachedSegmentResult>());

  const segmentOverlay = useMemo(
    () =>
      createCardSegmentOverlay(
        cardResultsRef.current,
        sharedSegmentCache,
        settings.cacheEnabled,
      ),
    [sharedSegmentCache, settings.cacheEnabled],
  );

  const completedInFlightRef = useRef(new Map<KeyString, ActiveSubscriptionEntry>());
  const liveCompletedRef = useRef(new Map<KeyString, KeyString>());
  const failedKeysRef = useRef(new Set<KeyString>());
  const autoRetryCountRef = useRef(new Map<KeyString, number>());
  const pendingAutoRetryKeysRef = useRef(new Set<KeyString>());
  const autoRetryTimersRef = useRef(new Map<KeyString, TimerHandle>());

  const activeSubRef = useRef<NullableSub>(null);
  const activeTimerRef = useRef<NullableTimer>(null);
  const activeFirstDirtyAtRef = useRef<NullableNumber>(null);
  const lastActiveRequestedLenRef = useRef(0);
  const liveActiveTextRef = useRef("");
  const activeFallbackRef = useRef("");
  const activeStreamingKeyRef = useRef<NullableKey>(null);
  const liveActiveParagraphIndexRef = useRef<NullableNumber>(null);
  const prevCompletedCountRef = useRef(0);

  const wholeSubRef = useRef<NullableSub>(null);
  const liveWholeTextRef = useRef("");
  const batchLookupDoneKeyRef = useRef<NullableKey>(null);
  const firstBatchDoneTokenRef = useRef<NullableKey>(null);
  const checkedLookupKeysRef = useRef(new Set<KeyString>());
  const forceRefreshKeysRef = useRef(new Set<KeyString>());
  const prevPhaseRef = useRef(phase);

  const clearActiveTailState = useCallback(() => {
    if (activeTimerRef.current !== null) {
      clearTimeout(activeTimerRef.current);
      activeTimerRef.current = null;
    }
    activeFirstDirtyAtRef.current = null;
    releaseEntry(activeSubRef.current);
    activeSubRef.current = null;
    activeStreamingKeyRef.current = null;
    lastActiveRequestedLenRef.current = 0;
    liveActiveTextRef.current = "";
    activeFallbackRef.current = "";
    liveActiveParagraphIndexRef.current = null;
  }, []);

  const clearAutoRetryKey = useCallback(
    (key: KeyString, options?: { readonly resetCount?: boolean }) => {
      const timer = autoRetryTimersRef.current.get(key);
      if (timer !== undefined) {
        clearTimeout(timer);
        autoRetryTimersRef.current.delete(key);
      }
      pendingAutoRetryKeysRef.current.delete(key);
      if (options?.resetCount) {
        autoRetryCountRef.current.delete(key);
      }
    },
    [],
  );

  const clearAutoRetryState = useCallback(() => {
    for (const timer of autoRetryTimersRef.current.values()) {
      clearTimeout(timer);
    }
    autoRetryTimersRef.current.clear();
    pendingAutoRetryKeysRef.current.clear();
    autoRetryCountRef.current.clear();
  }, []);

  const hasTerminalFailedKeys = useCallback(() => {
    for (const failedKey of failedKeysRef.current) {
      if (!pendingAutoRetryKeysRef.current.has(failedKey)) {
        return true;
      }
    }
    return false;
  }, []);

  const wakePendingAutoRetries = useCallback(() => {
    if (pendingAutoRetryKeysRef.current.size === 0) {
      return false;
    }
    const pendingKeys = [...pendingAutoRetryKeysRef.current];
    for (const pendingKey of pendingKeys) {
      // Preserve accumulated autoRetryCountRef so MAX_CLIENT_AUTO_RETRIES is strictly enforced
      clearAutoRetryKey(pendingKey);
      failedKeysRef.current.delete(pendingKey);
    }
    return true;
  }, [clearAutoRetryKey]);

  const cleanupAllWork = useCallback(() => {
    if (deltaFlushTimerRef.current !== null) {
      clearTimeout(deltaFlushTimerRef.current);
      deltaFlushTimerRef.current = null;
    }
    clearAutoRetryState();
    clearActiveTailState();

    releaseEntry(wholeSubRef.current);
    wholeSubRef.current = null;

    for (const entry of completedInFlightRef.current.values()) {
      releaseEntry(entry);
    }
    completedInFlightRef.current.clear();
  }, [clearAutoRetryState, clearActiveTailState]);

  // Reset per-profile runtime state when translation settings change
  useEffect(() => {
    cleanupAllWork();
    cardResultsRef.current.clear();
    liveCompletedRef.current.clear();
    failedKeysRef.current.clear();
    forceRefreshKeysRef.current.clear();
    liveWholeTextRef.current = "";
    batchLookupDoneKeyRef.current = null;
    firstBatchDoneTokenRef.current = null;
    checkedLookupKeysRef.current.clear();
    setError(null);
    setCheckingCache(false);
    bumpNow();
  }, [profileFingerprint, cleanupAllWork, bumpNow]);

  // Cleanup on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cleanupAllWork();
      cardResultsRef.current.clear();
    };
  }, [cleanupAllWork]);

  const effectiveStreamStyle = resolveEffectiveStreamStyle(settings);
  const allowLiveDeltas = effectiveStreamStyle === "live";

  const startStream = useCallback(
    (
      input: {
        readonly text: string;
        readonly contextHint?: string;
        readonly segmentKey?: string;
        readonly forceRefresh?: boolean;
        readonly streamDeltas?: boolean;
      },
      handlers: {
        onDelta: (fullText: string) => void;
        onDone: (event: Extract<TranslationStreamEvent, { type: "done" }>) => void;
        onError: (err: ThinkingTranslationError) => void;
      },
    ): NullableSub => {
      const client = runtime.settingsStore.getBoundClient();
      if (!client) {
        handlers.onError({
          code: "network_error",
          message: "Translation client is not connected.",
          retryable: true,
        });
        return null;
      }

      const controller = new AbortController();
      let settled = false;
      let handle: PluginSubscriptionHandle | undefined;
      let settledBeforeAssign = false;

      const releaseSettledHandle = () => {
        if (handle) {
          void handle.release().catch(() => {});
        } else {
          settledBeforeAssign = true;
        }
      };

      try {
        handle = client.subscribe(
          translationStreamSubscription,
          {
            text: input.text,
            targetLanguage: settings.targetLanguage,
            contextHint: input.contextHint,
            segmentKey: input.segmentKey,
            forceRefresh: input.forceRefresh,
            streamDeltas: input.streamDeltas ?? allowLiveDeltas,
          },
          (event) => {
            if (controller.signal.aborted || !mountedRef.current) return;
            if (event.type === "delta") {
              handlers.onDelta(event.fullText);
            } else if (event.type === "done") {
              settled = true;
              handlers.onDone(event);
              releaseSettledHandle();
            } else if (event.type === "error") {
              settled = true;
              handlers.onError({
                code: event.code,
                message: event.message,
                retryable: event.retryable,
                statusCode: event.statusCode,
              });
              releaseSettledHandle();
            }
          },
          {
            signal: controller.signal,
            onClosed: ({ error: closedError }) => {
              if (settled || controller.signal.aborted || !mountedRef.current) return;
              settled = true;
              handlers.onError({
                code: "upstream_error",
                message: closedError?.message || "Translation stream closed unexpectedly.",
                retryable: true,
              });
              releaseSettledHandle();
            },
          },
        );
      } catch (syncError) {
        const message =
          syncError instanceof Error ? syncError.message : "Invalid translation request.";
        handlers.onError({
          code: "invalid_request",
          message,
          retryable: false,
        });
        return null;
      }

      if (settledBeforeAssign) {
        void handle.release().catch(() => {});
        return null;
      }

      void handle.ready.catch((readyError: unknown) => {
        if (settled || controller.signal.aborted || !mountedRef.current) return;
        settled = true;
        const message =
          readyError instanceof Error ? readyError.message : "Failed to start translation stream.";
        handlers.onError({
          code: "network_error",
          message,
          retryable: true,
        });
        releaseSettledHandle();
      });

      return { handle, controller };
    },
    [runtime.settingsStore, settings.targetLanguage, allowLiveDeltas],
  );

  const wholeKey = useMemo(
    () => (trimmedText ? buildParagraphCacheKey(profileFingerprint, trimmedText) : ""),
    [profileFingerprint, trimmedText],
  );

  // Pass raw `text` (not trimmedText) so trailing blank lines activate `trailingBreak`.
  const partitions = useMemo(() => {
    const raw = partitionStreamingParagraphs(text, phase);
    const completed = splitOversizedParagraphs(raw.completed);
    return {
      completed,
      active: raw.active,
    };
  }, [text, phase]);

  // Immediately clear stale tail state whenever a paragraph finishes and advances completed.length
  // during streaming, preventing previous paragraph translations from duplicating into the new tail.
  useEffect(() => {
    const completedCount = partitions.completed.length;
    const prevCompletedCount = prevCompletedCountRef.current;
    const prevPhase = prevPhaseRef.current;

    if (prevPhase === "streaming" && phase === "complete") {
      if (activeTimerRef.current !== null) {
        clearTimeout(activeTimerRef.current);
        activeTimerRef.current = null;
      }
      activeFirstDirtyAtRef.current = null;
      const latestTail = liveActiveTextRef.current.trim()
        ? liveActiveTextRef.current
        : activeFallbackRef.current;
      const tailIndex = liveActiveParagraphIndexRef.current;
      releaseEntry(activeSubRef.current);
      activeSubRef.current = null;
      activeStreamingKeyRef.current = null;
      liveActiveTextRef.current = "";

      if (latestTail.trim().length > 0 && tailIndex === completedCount - 1) {
        activeFallbackRef.current = latestTail;
        liveActiveParagraphIndexRef.current = tailIndex;
      } else {
        activeFallbackRef.current = "";
        liveActiveParagraphIndexRef.current = null;
      }
      prevCompletedCountRef.current = completedCount;
      prevPhaseRef.current = phase;
      bumpNow();
      return;
    }

    if (phase === "streaming" && completedCount !== prevCompletedCount) {
      clearActiveTailState();
      prevCompletedCountRef.current = completedCount;
      prevPhaseRef.current = phase;
      bumpNow();
      return;
    }

    prevCompletedCountRef.current = completedCount;
    prevPhaseRef.current = phase;
  }, [phase, partitions.completed.length, clearActiveTailState, bumpNow]);

  const completedKeys = useMemo(
    () =>
      partitions.completed.map((paragraph, index) =>
        buildParagraphCacheKey(
          profileFingerprint,
          paragraph,
          buildContextHint(partitions.completed, index),
          usesContextHint,
        ),
      ),
    [partitions.completed, profileFingerprint, usesContextHint],
  );

  const activeKey = useMemo(
    () =>
      partitions.active
        ? buildParagraphCacheKey(
            profileFingerprint,
            partitions.active,
            buildContextHint(partitions.completed, partitions.completed.length),
            usesContextHint,
          )
        : null,
    [partitions.active, partitions.completed, profileFingerprint, usesContextHint],
  );

  const hasIncrementalHistory = useMemo(() => {
    if (activeFallbackRef.current.trim().length > 0) {
      return true;
    }
    if (completedKeys.length === 0) return false;
    for (const key of completedKeys) {
      if (
        segmentOverlay.has(key) ||
        completedInFlightRef.current.has(key) ||
        liveCompletedRef.current.has(key)
      ) {
        return true;
      }
    }
    return false;
  }, [completedKeys, segmentOverlay, renderTick]);

  const hasWholeCacheHit = wholeKey.length > 0 && segmentOverlay.has(wholeKey);

  const useWholeTextPath = shouldUseWholeTextPath({
    phase,
    trimmedText,
    paragraphCount: partitions.completed.length,
    hasWholeCacheHit,
    hasIncrementalHistory,
  });

  // If the user switches away from live mode mid-stream, clear active tail & partial delta buffers
  useEffect(() => {
    if (!allowLiveDeltas) {
      clearActiveTailState();
      liveCompletedRef.current.clear();
      liveWholeTextRef.current = "";
      bumpNow();
    }
  }, [allowLiveDeltas, clearActiveTailState, bumpNow]);

  const allowUpstream = shouldAllowUpstreamTranslation({
    mode: settings.mode,
    manualRequested,
    isExpanded,
    translateCollapsed: settings.translateCollapsed,
  });

  // Zero-cost batch disk cache prewarm on complete phase (runs even while collapsed; never during streaming).
  // For large cards (>64 segments), unlocks head translation immediately after chunk 0 resolves.
  useEffect(() => {
    if (phase !== "complete" || !trimmedText) return;

    const lookupToken = `${wholeKey}::${retryNonce}`;
    const isForceRefresh =
      forceRefreshKeysRef.current.has(wholeKey) ||
      completedKeys.some((key) => forceRefreshKeysRef.current.has(key));
    if (isForceRefresh) {
      batchLookupDoneKeyRef.current = lookupToken;
      firstBatchDoneTokenRef.current = lookupToken;
      setCheckingCache(false);
      return;
    }

    if (batchLookupDoneKeyRef.current === lookupToken) return;

    const allCompletedCached =
      completedKeys.length > 0 && completedKeys.every((key) => segmentOverlay.has(key));
    if (segmentOverlay.has(wholeKey) || (completedKeys.length > 1 && allCompletedCached)) {
      batchLookupDoneKeyRef.current = lookupToken;
      firstBatchDoneTokenRef.current = lookupToken;
      setCheckingCache(false);
      return;
    }

    const client = runtime.settingsStore.getBoundClient();
    if (!client) return;

    type BatchLookupItem =
      | {
          readonly kind: "whole";
          readonly key: KeyString;
          readonly text: KeyString;
          readonly contextHint: null;
        }
      | {
          readonly kind: "paragraph";
          readonly index: number;
          readonly key: KeyString;
          readonly text: KeyString;
          readonly contextHint: KeyString | null;
        };

    const items: BatchLookupItem[] = [];
    if (trimmedText.length <= MAX_SERVER_TEXT_CHARS) {
      items.push({
        kind: "whole",
        key: wholeKey,
        text: trimmedText,
        contextHint: null,
      });
    }

    if (partitions.completed.length > 1) {
      for (let index = 0; index < partitions.completed.length; index += 1) {
        const key = completedKeys[index];
        const paragraphText = partitions.completed[index];
        if (!key || !paragraphText || paragraphText.length > MAX_SERVER_TEXT_CHARS) continue;
        if (segmentOverlay.has(key)) continue;
        items.push({
          kind: "paragraph",
          index,
          key,
          text: paragraphText,
          contextHint: usesContextHint
            ? (buildContextHint(partitions.completed, index) ?? null)
            : null,
        });
      }
    }

    if (items.length === 0) {
      batchLookupDoneKeyRef.current = lookupToken;
      firstBatchDoneTokenRef.current = lookupToken;
      setCheckingCache(false);
      return;
    }

    const chunks = chunkCacheLookupItems(items, 64);
    let cancelled = false;
    checkedLookupKeysRef.current.clear();
    firstBatchDoneTokenRef.current = null;
    setCheckingCache(true);

    void (async () => {
      try {
        let wholeHit = false;
        for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
          const chunk = chunks[chunkIndex];
          if (cancelled || !mountedRef.current) return;
          const response = await client.rpc(translationLookupCacheRpc, {
            texts: chunk.map((item) => item.text),
            targetLanguage: settings.targetLanguage,
            contextHints: chunk.map((item) => item.contextHint),
          });
          if (cancelled || !mountedRef.current) return;

          for (let i = 0; i < chunk.length; i += 1) {
            const item = chunk[i];
            if (!item) continue;
            checkedLookupKeysRef.current.add(item.key);
            const result = response.results[i];
            if (!result?.hit) continue;

            const cachedEntry: CachedSegmentResult = {
              translatedText: result.translatedText,
              skipped: result.skipped,
              skipReason: result.skipReason,
              fromCache: true,
              detectedLanguage: result.detectedLanguage,
            };

            if (item.kind === "whole") {
              wholeHit = true;
              segmentOverlay.set(item.key, cachedEntry);
              break;
            }

            segmentOverlay.set(item.key, cachedEntry);
          }

          if (chunkIndex === 0) {
            firstBatchDoneTokenRef.current = lookupToken;
          }

          if (wholeHit) break;

          // Unlock head translation immediately after chunk 0 (and each subsequent chunk)
          // for long cards while remaining cache lookup chunks run in the background.
          if (chunks.length > 1 && chunkIndex < chunks.length - 1) {
            bumpNow();
            setQueueTick((value) => value + 1);
          }
        }

        if (cancelled || !mountedRef.current) return;
        firstBatchDoneTokenRef.current = lookupToken;
        batchLookupDoneKeyRef.current = lookupToken;
        setCheckingCache(false);
        if (wholeHit) {
          setError(null);
        }
        bumpNow();
        setQueueTick((value) => value + 1);
      } catch {
        if (cancelled || !mountedRef.current) return;
        firstBatchDoneTokenRef.current = lookupToken;
        batchLookupDoneKeyRef.current = lookupToken;
        setCheckingCache(false);
        bumpNow();
        setQueueTick((value) => value + 1);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    phase,
    trimmedText,
    wholeKey,
    completedKeys,
    partitions.completed,
    retryNonce,
    settings.targetLanguage,
    usesContextHint,
    runtime.settingsStore,
    segmentOverlay,
    bumpNow,
  ]);

  // Main orchestration effect
  useEffect(() => {
    if (!trimmedText) return;

    const lookupToken = `${wholeKey}::${retryNonce}`;
    const isForceRefresh =
      forceRefreshKeysRef.current.has(wholeKey) ||
      completedKeys.some((key) => forceRefreshKeysRef.current.has(key));
    const allCompletedCached =
      completedKeys.length > 0 && completedKeys.every((key) => segmentOverlay.has(key));

    const firstChunkReady =
      firstBatchDoneTokenRef.current === lookupToken ||
      batchLookupDoneKeyRef.current === lookupToken;

    // Wait for chunk 0 of the local disk cache lookup before dispatching upstream requests on complete phase
    if (
      phase === "complete" &&
      !isForceRefresh &&
      !firstChunkReady &&
      !segmentOverlay.has(wholeKey) &&
      (completedKeys.length <= 1 || !allCompletedCached) &&
      runtime.settingsStore.getBoundClient() !== null
    ) {
      return;
    }

    // Path A: Single-paragraph completed reasoning or legacy whole-text cache hit
    if (useWholeTextPath) {
      if (segmentOverlay.has(wholeKey)) {
        setCheckingCache(false);
        return;
      }
      if (wholeSubRef.current) return;
      if (failedKeysRef.current.has(wholeKey)) return;
      if (!allowUpstream) return;

      const forceRefresh = forceRefreshKeysRef.current.delete(wholeKey);
      setError(null);
      liveWholeTextRef.current = "";

      const sub = startStream(
        {
          text: trimmedText,
          segmentKey: buildSegmentKey(profileFingerprint, 0, trimmedText),
          forceRefresh: forceRefresh || undefined,
          streamDeltas: allowLiveDeltas,
        },
        {
          onDelta: (fullText) => {
            if (!allowLiveDeltas) return;
            liveWholeTextRef.current = fullText;
            scheduleThrottledBump(fullText);
          },
          onDone: (event) => {
            wholeSubRef.current = null;
            liveWholeTextRef.current = "";
            if (
              event.configFingerprint &&
              event.configFingerprint !== profileFingerprintRef.current
            ) {
              bumpNow();
              return;
            }
            clearAutoRetryKey(wholeKey, { resetCount: true });
            failedKeysRef.current.delete(wholeKey);
            activeFallbackRef.current = "";
            segmentOverlay.set(
              wholeKey,
              {
                translatedText: event.translatedText,
                skipped: event.skipped,
                skipReason: event.skipReason,
                fromCache: event.fromCache,
                detectedLanguage: event.detectedLanguage,
              },
              { cacheable: event.complete !== false },
            );
            setError(null);
            bumpNow();
          },
          onError: (err) => {
            wholeSubRef.current = null;
            if (err.code === "disabled") {
              clearAutoRetryKey(wholeKey, { resetCount: true });
              failedKeysRef.current.delete(wholeKey);
              setError(null);
              bumpNow();
              return;
            }
            failedKeysRef.current.add(wholeKey);
            const attempt = autoRetryCountRef.current.get(wholeKey) ?? 0;
            const delayMs = computeClientAutoRetryDelay({
              attempt,
              code: err.code,
              retryable: err.retryable,
            });
            if (delayMs !== null) {
              const existingTimer = autoRetryTimersRef.current.get(wholeKey);
              if (existingTimer !== undefined) {
                clearTimeout(existingTimer);
              }
              autoRetryCountRef.current.set(wholeKey, attempt + 1);
              pendingAutoRetryKeysRef.current.add(wholeKey);
              const timer = setTimeout(() => {
                autoRetryTimersRef.current.delete(wholeKey);
                if (!mountedRef.current) return;
                pendingAutoRetryKeysRef.current.delete(wholeKey);
                failedKeysRef.current.delete(wholeKey);
                bumpNow();
                setQueueTick((value) => value + 1);
              }, delayMs);
              autoRetryTimersRef.current.set(wholeKey, timer);
              bumpNow();
              return;
            }
            clearAutoRetryKey(wholeKey);
            setError(err);
            bumpNow();
          },
        },
      );
      wholeSubRef.current = sub;
      bumpNow();
      return;
    }

    // Strict collapsed guard for streaming / progressive paragraph path:
    // Never fire upstream requests while collapsed unless translateCollapsed is enabled,
    // and release any active tail subscription immediately on collapse.
    if (!allowUpstream) {
      if (activeTimerRef.current !== null) {
        clearTimeout(activeTimerRef.current);
        activeTimerRef.current = null;
      }
      activeFirstDirtyAtRef.current = null;
      releaseEntry(activeSubRef.current);
      activeSubRef.current = null;
      activeStreamingKeyRef.current = null;
      return;
    }

    forceRefreshKeysRef.current.delete(wholeKey);

    // Path B: Progressive paragraph translation (streaming + multi-paragraph completed)
    const plan = planIncrementalTranslation({
      rawText: text,
      phase,
      profileFingerprint,
      cache: segmentOverlay,
      lastRequestedActiveLength: lastActiveRequestedLenRef.current,
      mode: settings.mode,
      manualRequested,
      streamWhileThinking: settings.streamWhileThinking,
      streamStyle: effectiveStreamStyle,
      isExpanded,
      translateCollapsed: settings.translateCollapsed,
      usesContextHint,
      partitions,
    });

    const batchStillInProgress =
      phase === "complete" &&
      !isForceRefresh &&
      batchLookupDoneKeyRef.current !== lookupToken;

    // 1. Dispatch missing completed paragraphs with bounded sliding concurrency
    const dispatchIndices = selectParagraphsToDispatch({
      missingIndices: plan.missingCompletedIndices,
      completedKeys: plan.completedKeys,
      inFlightKeys: completedInFlightRef.current,
      failedKeys: failedKeysRef.current,
      maxInFlight: Math.max(1, settings.maxConcurrency),
      allowedKeys: batchStillInProgress ? checkedLookupKeysRef.current : null,
    });

    for (const index of dispatchIndices) {
      const key = plan.completedKeys[index];
      const paragraphText = plan.completed[index];
      if (!key || !paragraphText) continue;

      // Oversized intact fenced code block needs no translation
      if (paragraphText.length > MAX_SERVER_TEXT_CHARS && isFencedCodeBlockOnly(paragraphText)) {
        segmentOverlay.set(
          key,
          {
            translatedText: paragraphText,
            skipped: true,
            skipReason: "empty",
            fromCache: false,
          },
          { cacheable: false },
        );
        bumpNow();
        setQueueTick((value) => value + 1);
        continue;
      }

      const forceRefresh = forceRefreshKeysRef.current.delete(key);
      const contextHint = usesContextHint ? buildContextHint(plan.completed, index) : undefined;

      const sub = startStream(
        {
          text: paragraphText,
          contextHint,
          segmentKey: buildSegmentKey(profileFingerprint, index, paragraphText),
          forceRefresh: forceRefresh || undefined,
          streamDeltas: allowLiveDeltas,
        },
        {
          onDelta: (fullText) => {
            if (!allowLiveDeltas) return;
            liveCompletedRef.current.set(key, fullText);
            if (
              index === plan.completed.length - 1 &&
              fullText.length >= activeFallbackRef.current.length
            ) {
              activeFallbackRef.current = "";
            }
            scheduleThrottledBump(fullText);
          },
          onDone: (event) => {
            completedInFlightRef.current.delete(key);
            liveCompletedRef.current.delete(key);
            if (
              event.configFingerprint &&
              event.configFingerprint !== profileFingerprintRef.current
            ) {
              bumpNow();
              setQueueTick((value) => value + 1);
              return;
            }
            clearAutoRetryKey(key, { resetCount: true });
            failedKeysRef.current.delete(key);
            if (index === plan.completed.length - 1) {
              activeFallbackRef.current = "";
              if (liveActiveParagraphIndexRef.current === index) {
                liveActiveParagraphIndexRef.current = null;
              }
            }
            segmentOverlay.set(
              key,
              {
                translatedText: event.translatedText,
                skipped: event.skipped,
                skipReason: event.skipReason,
                fromCache: event.fromCache,
                detectedLanguage: event.detectedLanguage,
              },
              { cacheable: event.complete !== false },
            );
            wakePendingAutoRetries();
            if (!hasTerminalFailedKeys()) {
              setError(null);
            }
            bumpNow();
            setQueueTick((value) => value + 1);
          },
          onError: (err) => {
            completedInFlightRef.current.delete(key);
            liveCompletedRef.current.delete(key);
            if (err.code === "disabled") {
              clearAutoRetryKey(key, { resetCount: true });
              failedKeysRef.current.delete(key);
              setError(null);
              bumpNow();
              return;
            }
            failedKeysRef.current.add(key);
            const attempt = autoRetryCountRef.current.get(key) ?? 0;
            const delayMs = computeClientAutoRetryDelay({
              attempt,
              code: err.code,
              retryable: err.retryable,
            });
            if (delayMs !== null) {
              const existingTimer = autoRetryTimersRef.current.get(key);
              if (existingTimer !== undefined) {
                clearTimeout(existingTimer);
              }
              autoRetryCountRef.current.set(key, attempt + 1);
              pendingAutoRetryKeysRef.current.add(key);
              const timer = setTimeout(() => {
                autoRetryTimersRef.current.delete(key);
                if (!mountedRef.current) return;
                pendingAutoRetryKeysRef.current.delete(key);
                failedKeysRef.current.delete(key);
                bumpNow();
                setQueueTick((value) => value + 1);
              }, delayMs);
              autoRetryTimersRef.current.set(key, timer);
              bumpNow();
              setQueueTick((value) => value + 1);
              return;
            }
            clearAutoRetryKey(key);
            setError(err);
            bumpNow();
            setQueueTick((value) => value + 1);
          },
        },
      );

      if (sub) {
        completedInFlightRef.current.set(key, sub);
        bumpNow();
      }
    }

    // 2. Debounced streaming translation for the active tail paragraph (with max-wait cap)
    if (plan.shouldTranslateActive && plan.active && plan.activeKey) {
      const targetText = plan.active;
      const targetKey = plan.activeKey;
      const tailContextHint = usesContextHint
        ? buildContextHint(plan.completed, plan.completed.length)
        : undefined;
      const tailIndex = plan.completed.length;

      const launchActiveTail = () => {
        activeTimerRef.current = null;
        activeFirstDirtyAtRef.current = null;
        if (!mountedRef.current) return;
        if (segmentOverlay.has(targetKey)) return;

        // Preserve existing tail text ONLY if it belongs to this same paragraph index
        if (
          liveActiveParagraphIndexRef.current === tailIndex &&
          liveActiveTextRef.current.trim().length > 0
        ) {
          activeFallbackRef.current = liveActiveTextRef.current;
        } else if (liveActiveParagraphIndexRef.current !== tailIndex) {
          activeFallbackRef.current = "";
        }

        liveActiveTextRef.current = "";
        liveActiveParagraphIndexRef.current = tailIndex;
        releaseEntry(activeSubRef.current);
        activeSubRef.current = null;

        lastActiveRequestedLenRef.current = targetText.length;
        activeStreamingKeyRef.current = targetKey;

        const sub = startStream(
          {
            text: targetText,
            contextHint: tailContextHint,
            segmentKey: buildSegmentKey(profileFingerprint, tailIndex, targetText),
            streamDeltas: true,
          },
          {
            onDelta: (fullText) => {
              if (activeStreamingKeyRef.current !== targetKey) return;
              liveActiveTextRef.current = fullText;
              const existingFallback = activeFallbackRef.current;
              // Buffer silently while refreshing an existing tail so height never collapses
              if (existingFallback.length > 0 && fullText.length < existingFallback.length) {
                return;
              }
              if (existingFallback.length > 0) {
                activeFallbackRef.current = "";
              }
              scheduleThrottledBump(fullText);
            },
            onDone: (event) => {
              if (activeStreamingKeyRef.current !== targetKey) return;
              activeSubRef.current = null;
              if (
                event.configFingerprint &&
                event.configFingerprint !== profileFingerprintRef.current
              ) {
                bumpNow();
                return;
              }
              liveActiveTextRef.current = event.translatedText;
              activeFallbackRef.current = "";
              liveActiveParagraphIndexRef.current = tailIndex;
              segmentOverlay.set(
                targetKey,
                {
                  translatedText: event.translatedText,
                  skipped: event.skipped,
                  skipReason: event.skipReason,
                  fromCache: event.fromCache,
                  detectedLanguage: event.detectedLanguage,
                },
                { cacheable: event.complete !== false },
              );
              const woke = wakePendingAutoRetries();
              if (!hasTerminalFailedKeys()) {
                setError(null);
              }
              bumpNow();
              if (woke) {
                setQueueTick((value) => value + 1);
              }
            },
            onError: (err) => {
              if (activeStreamingKeyRef.current !== targetKey) return;
              activeSubRef.current = null;
              if (err.code === "disabled") {
                setError(null);
                bumpNow();
                return;
              }
              setError(err);
              bumpNow();
            },
          },
        );
        activeSubRef.current = sub;
        bumpNow();
      };

      const now = Date.now();
      if (activeFirstDirtyAtRef.current === null) {
        activeFirstDirtyAtRef.current = now;
      }
      const delay = computeLiveTailDebounceDelay({
        debounceMs: settings.streamDebounceMs,
        nowMs: now,
        firstDirtyAtMs: activeFirstDirtyAtRef.current,
      });

      if (activeTimerRef.current !== null) {
        clearTimeout(activeTimerRef.current);
        activeTimerRef.current = null;
      }

      if (delay <= 0) {
        launchActiveTail();
      } else {
        activeTimerRef.current = setTimeout(launchActiveTail, delay);
      }
    } else if (!plan.shouldTranslateActive) {
      activeFirstDirtyAtRef.current = null;
    }
  }, [
    text,
    trimmedText,
    phase,
    profileFingerprint,
    usesContextHint,
    partitions,
    settings.mode,
    settings.targetLanguage,
    settings.streamWhileThinking,
    settings.maxConcurrency,
    effectiveStreamStyle,
    allowLiveDeltas,
    settings.streamDebounceMs,
    settings.translateCollapsed,
    isExpanded,
    allowUpstream,
    manualRequested,
    retryNonce,
    queueTick,
    useWholeTextPath,
    wholeKey,
    completedKeys,
    runtime.settingsStore,
    segmentOverlay,
    startStream,
    clearAutoRetryKey,
    wakePendingAutoRetries,
    hasTerminalFailedKeys,
    bumpNow,
    scheduleThrottledBump,
  ]);

  const translateNow = useCallback(() => {
    clearAutoRetryState();
    failedKeysRef.current.clear();
    setError(null);
    setManualRequested(true);
    setQueueTick((value) => value + 1);
    bumpNow();
  }, [clearAutoRetryState, bumpNow]);

  const retry = useCallback(() => {
    if (!useWholeTextPath) {
      const retryPlan = planRetryAction({
        completedKeys,
        cache: segmentOverlay,
        failedKeys: failedKeysRef.current,
      });
      if (retryPlan.mode === "partial") {
        // Retry ONLY failed paragraphs without discarding or force-refreshing succeeded segments
        for (const key of retryPlan.retryKeys) {
          clearAutoRetryKey(key, { resetCount: true });
          failedKeysRef.current.delete(key);
        }
        setError(null);
        setManualRequested(true);
        setQueueTick((value) => value + 1);
        bumpNow();
        return;
      }
    }

    cleanupAllWork();
    failedKeysRef.current.clear();
    liveCompletedRef.current.clear();
    liveWholeTextRef.current = "";
    forceRefreshKeysRef.current.clear();

    if (wholeKey) {
      segmentOverlay.delete(wholeKey);
      forceRefreshKeysRef.current.add(wholeKey);
    }
    for (const key of completedKeys) {
      segmentOverlay.delete(key);
      forceRefreshKeysRef.current.add(key);
    }
    if (activeKey) {
      segmentOverlay.delete(activeKey);
    }

    batchLookupDoneKeyRef.current = null;
    firstBatchDoneTokenRef.current = null;
    checkedLookupKeysRef.current.clear();
    setError(null);
    setManualRequested(true);
    setRetryNonce((value) => value + 1);
    setQueueTick((value) => value + 1);
    bumpNow();
  }, [
    useWholeTextPath,
    cleanupAllWork,
    clearAutoRetryKey,
    wholeKey,
    completedKeys,
    activeKey,
    segmentOverlay,
    bumpNow,
  ]);

  // Compute rendered view state
  return useMemo<UseThinkingTranslationResult>(() => {
    if (!trimmedText) {
      return {
        status: "idle",
        translatedText: "",
        hasTranslation: false,
        skipped: false,
        fromCache: false,
        error: null,
        progress: null,
        untranslatedCount: 0,
        failedCount: 0,
        translateNow,
        retry,
      };
    }

    if (useWholeTextPath) {
      const cachedWhole = segmentOverlay.get(wholeKey);
      if (cachedWhole) {
        const normalizedWhole = normalizeWholeTextParagraphBreaks(
          cachedWhole.translatedText,
          partitions.completed.length,
        );
        return {
          status: cachedWhole.skipped ? "skipped" : "done",
          translatedText: normalizedWhole,
          hasTranslation: normalizedWhole.length > 0,
          skipped: cachedWhole.skipped,
          fromCache: cachedWhole.fromCache,
          error: null,
          progress: null,
          untranslatedCount: 0,
          failedCount: 0,
          translateNow,
          retry,
        };
      }

      const rawLiveWhole = liveWholeTextRef.current.trim()
        ? liveWholeTextRef.current
        : activeFallbackRef.current;
      const liveWhole = rawLiveWhole.trim()
        ? normalizeWholeTextParagraphBreaks(rawLiveWhole, partitions.completed.length)
        : "";
      const hasLiveWhole = liveWhole.length > 0;
      const wholePendingRetry = pendingAutoRetryKeysRef.current.has(wholeKey);
      const wholeFailed = failedKeysRef.current.has(wholeKey) && !wholePendingRetry ? 1 : 0;

      if (error && !wholeSubRef.current && !wholePendingRetry) {
        return {
          status: "error",
          translatedText: liveWhole,
          hasTranslation: hasLiveWhole,
          skipped: false,
          fromCache: false,
          error,
          progress: null,
          untranslatedCount: 1,
          failedCount: Math.max(1, wholeFailed),
          translateNow,
          retry,
        };
      }
      if (wholeSubRef.current || wholePendingRetry) {
        return {
          status: hasLiveWhole ? "streaming" : "translating",
          translatedText: liveWhole,
          hasTranslation: hasLiveWhole,
          skipped: false,
          fromCache: false,
          error: null,
          progress: null,
          untranslatedCount: 1,
          failedCount: 0,
          translateNow,
          retry,
        };
      }
      return {
        status: checkingCache ? "checking_cache" : "idle",
        translatedText: liveWhole,
        hasTranslation: hasLiveWhole,
        skipped: false,
        fromCache: false,
        error: null,
        progress: null,
        untranslatedCount: 1,
        failedCount: wholeFailed,
        translateNow,
        retry,
      };
    }

    const assembled = assembleDisplayTranslation({
      completed: partitions.completed,
      active: partitions.active,
      completedKeys,
      activeKey,
      cache: segmentOverlay,
      liveCompletedByKey: liveCompletedRef.current,
      liveActiveText: liveActiveTextRef.current,
      activeFallbackText: activeFallbackRef.current,
      liveActiveParagraphIndex: liveActiveParagraphIndexRef.current,
      inFlightCompletedKeys: completedInFlightRef.current,
    });

    const isBusy =
      completedInFlightRef.current.size > 0 ||
      pendingAutoRetryKeysRef.current.size > 0 ||
      activeSubRef.current !== null ||
      activeTimerRef.current !== null;

    let cachedCompletedCount = 0;
    let failedCompletedCount = 0;
    let hasPendingUnfailed = false;
    for (const key of completedKeys) {
      if (segmentOverlay.has(key)) {
        cachedCompletedCount += 1;
      } else if (failedKeysRef.current.has(key)) {
        if (pendingAutoRetryKeysRef.current.has(key)) {
          hasPendingUnfailed = true;
        } else {
          failedCompletedCount += 1;
        }
      } else {
        hasPendingUnfailed = true;
      }
    }

    const activeUntranslated = activeKey && !segmentOverlay.has(activeKey) ? 1 : 0;
    const untranslatedCount = completedKeys.length - cachedCompletedCount + activeUntranslated;

    const allCompletedReady =
      completedKeys.length > 0 && cachedCompletedCount === completedKeys.length;

    const progress =
      completedKeys.length > 1
        ? { completed: cachedCompletedCount, total: completedKeys.length }
        : null;

    let status: ThinkingTranslationStatus;
    if (error && !isBusy && !(phase === "complete" && allowUpstream && hasPendingUnfailed)) {
      status = "error";
    } else if (phase === "complete" && allCompletedReady) {
      status = assembled.allSkipped ? "skipped" : "done";
    } else if (
      isBusy ||
      (phase === "streaming" && allowUpstream && effectiveStreamStyle !== "complete") ||
      (phase === "complete" && allowUpstream && !allCompletedReady && hasPendingUnfailed)
    ) {
      status = assembled.hasAnyTranslation ? "streaming" : "translating";
    } else if (checkingCache) {
      status = "checking_cache";
    } else {
      status = "idle";
    }

    return {
      status,
      translatedText: assembled.text,
      hasTranslation: assembled.hasAnyTranslation,
      skipped: assembled.allSkipped,
      fromCache: assembled.allFromCache,
      error,
      progress,
      untranslatedCount,
      failedCount: failedCompletedCount,
      translateNow,
      retry,
    };
  }, [
    trimmedText,
    useWholeTextPath,
    wholeKey,
    partitions,
    activeKey,
    completedKeys,
    segmentOverlay,
    phase,
    allowUpstream,
    effectiveStreamStyle,
    checkingCache,
    error,
    renderTick,
    translateNow,
    retry,
  ]);
}
