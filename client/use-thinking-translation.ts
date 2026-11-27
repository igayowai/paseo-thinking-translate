import type { PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  translationLookupCacheRpc,
  translationStreamSubscription,
  type TranslationErrorCode,
  type TranslationStreamEvent,
} from "../shared/contracts.ts";
import type { TranslationSettingsValues } from "../shared/settings.ts";
import { partitionStreamingParagraphs } from "../shared/text.ts";
import { getBoundClient } from "./settings-store.ts";
import {
  assembleDisplayTranslation,
  buildContextHint,
  buildParagraphCacheKey,
  buildSegmentKey,
  chunkCacheLookupItems,
  ClientTranslationCache,
  computeProfileFingerprint,
  extractCacheProfile,
  planIncrementalTranslation,
  resolveEffectiveStreamStyle,
  selectParagraphsToDispatch,
  shouldAllowUpstreamTranslation,
  shouldUseWholeTextPath,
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
type NullableTimer = ReturnType<SetTimeoutFn> | null;
type NullableSub = ActiveSubscriptionEntry | null;

const DELTA_FLUSH_INTERVAL_MS = 380;
const SENTENCE_BOUNDARY_MIN_INTERVAL_MS = 180;
const SENTENCE_BOUNDARY_RE = /[。！？.!?\n]$/;

const clientSegmentCache = new ClientTranslationCache(1000);

export function clearClientTranslationCache(): void {
  clientSegmentCache.clear();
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

  const completedInFlightRef = useRef(new Map<KeyString, ActiveSubscriptionEntry>());
  const liveCompletedRef = useRef(new Map<KeyString, KeyString>());
  const failedKeysRef = useRef(new Set<KeyString>());

  const activeSubRef = useRef<NullableSub>(null);
  const activeTimerRef = useRef<NullableTimer>(null);
  const lastActiveRequestedLenRef = useRef(0);
  const liveActiveTextRef = useRef("");
  const activeFallbackRef = useRef("");
  const activeStreamingKeyRef = useRef<NullableKey>(null);
  const liveActiveParagraphIndexRef = useRef<NullableNumber>(null);
  const prevCompletedCountRef = useRef(0);

  const wholeSubRef = useRef<NullableSub>(null);
  const liveWholeTextRef = useRef("");
  const batchLookupDoneKeyRef = useRef<NullableKey>(null);
  const forceRefreshKeysRef = useRef(new Set<KeyString>());
  const prevPhaseRef = useRef(phase);

  const clearActiveTailState = useCallback(() => {
    if (activeTimerRef.current !== null) {
      clearTimeout(activeTimerRef.current);
      activeTimerRef.current = null;
    }
    releaseEntry(activeSubRef.current);
    activeSubRef.current = null;
    activeStreamingKeyRef.current = null;
    lastActiveRequestedLenRef.current = 0;
    liveActiveTextRef.current = "";
    activeFallbackRef.current = "";
    liveActiveParagraphIndexRef.current = null;
  }, []);

  const cleanupAllWork = useCallback(() => {
    if (deltaFlushTimerRef.current !== null) {
      clearTimeout(deltaFlushTimerRef.current);
      deltaFlushTimerRef.current = null;
    }
    clearActiveTailState();

    releaseEntry(wholeSubRef.current);
    wholeSubRef.current = null;

    for (const entry of completedInFlightRef.current.values()) {
      releaseEntry(entry);
    }
    completedInFlightRef.current.clear();
  }, [clearActiveTailState]);

  // Reset per-profile runtime state when translation settings change
  useEffect(() => {
    cleanupAllWork();
    liveCompletedRef.current.clear();
    failedKeysRef.current.clear();
    forceRefreshKeysRef.current.clear();
    liveWholeTextRef.current = "";
    batchLookupDoneKeyRef.current = null;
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
    };
  }, [cleanupAllWork]);

  const startStream = useCallback(
    (
      input: {
        readonly text: string;
        readonly contextHint?: string;
        readonly segmentKey?: string;
        readonly forceRefresh?: boolean;
      },
      handlers: {
        onDelta: (fullText: string) => void;
        onDone: (event: Extract<TranslationStreamEvent, { type: "done" }>) => void;
        onError: (err: ThinkingTranslationError) => void;
      },
    ): NullableSub => {
      const client = getBoundClient();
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

      const handle = client.subscribe(
        translationStreamSubscription,
        {
          text: input.text,
          targetLanguage: settings.targetLanguage,
          contextHint: input.contextHint,
          segmentKey: input.segmentKey,
          forceRefresh: input.forceRefresh,
        },
        (event) => {
          if (controller.signal.aborted || !mountedRef.current) return;
          if (event.type === "delta") {
            handlers.onDelta(event.fullText);
          } else if (event.type === "done") {
            settled = true;
            handlers.onDone(event);
          } else if (event.type === "error") {
            settled = true;
            handlers.onError({
              code: event.code,
              message: event.message,
              retryable: event.retryable,
              statusCode: event.statusCode,
            });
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
          },
        },
      );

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
      });

      return { handle, controller };
    },
    [settings.targetLanguage],
  );

  const wholeKey = useMemo(
    () => (trimmedText ? buildParagraphCacheKey(profileFingerprint, trimmedText) : ""),
    [profileFingerprint, trimmedText],
  );

  const partitions = useMemo(
    () => partitionStreamingParagraphs(trimmedText, phase),
    [trimmedText, phase],
  );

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
      partitions.completed.map((paragraph) =>
        buildParagraphCacheKey(profileFingerprint, paragraph),
      ),
    [partitions.completed, profileFingerprint],
  );

  const hasIncrementalHistory = useMemo(() => {
    if (completedKeys.length === 0) return false;
    for (const key of completedKeys) {
      if (
        clientSegmentCache.has(key) ||
        completedInFlightRef.current.has(key) ||
        liveCompletedRef.current.has(key)
      ) {
        return true;
      }
    }
    return false;
  }, [completedKeys, renderTick]);

  const hasWholeCacheHit = wholeKey.length > 0 && clientSegmentCache.has(wholeKey);

  const useWholeTextPath = shouldUseWholeTextPath({
    phase,
    trimmedText,
    paragraphCount: partitions.completed.length,
    hasWholeCacheHit,
    hasIncrementalHistory,
  });

  const effectiveStreamStyle = resolveEffectiveStreamStyle(settings);
  const allowLiveDeltas = effectiveStreamStyle === "live";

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
  // Always routes via getBoundClient() so cross-plugin slot mounts hit this plugin's daemon subprocess.
  useEffect(() => {
    if (phase !== "complete" || !trimmedText) return;

    const lookupToken = `${wholeKey}::${retryNonce}`;
    const isForceRefresh =
      forceRefreshKeysRef.current.has(wholeKey) ||
      completedKeys.some((key) => forceRefreshKeysRef.current.has(key));
    if (isForceRefresh) {
      batchLookupDoneKeyRef.current = lookupToken;
      setCheckingCache(false);
      return;
    }

    if (batchLookupDoneKeyRef.current === lookupToken) return;

    const allCompletedCached =
      completedKeys.length > 0 && completedKeys.every((key) => clientSegmentCache.has(key));
    if (clientSegmentCache.has(wholeKey) || (completedKeys.length > 1 && allCompletedCached)) {
      batchLookupDoneKeyRef.current = lookupToken;
      setCheckingCache(false);
      return;
    }

    const client = getBoundClient();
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
    if (trimmedText.length <= 100_000) {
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
        if (!key || !paragraphText || paragraphText.length > 100_000) continue;
        if (clientSegmentCache.has(key)) continue;
        items.push({
          kind: "paragraph",
          index,
          key,
          text: paragraphText,
          contextHint: buildContextHint(partitions.completed, index) ?? null,
        });
      }
    }

    if (items.length === 0) {
      batchLookupDoneKeyRef.current = lookupToken;
      setCheckingCache(false);
      return;
    }

    const chunks = chunkCacheLookupItems(items, 64);
    let cancelled = false;
    setCheckingCache(true);

    void (async () => {
      try {
        let wholeHit = false;
        for (const chunk of chunks) {
          if (cancelled || !mountedRef.current) return;
          const response = await client.rpc(translationLookupCacheRpc, {
            texts: chunk.map((item) => item.text),
            targetLanguage: settings.targetLanguage,
            contextHints: chunk.map((item) => item.contextHint),
          });
          if (cancelled || !mountedRef.current) return;

          for (let i = 0; i < chunk.length; i += 1) {
            const item = chunk[i];
            const result = response.results[i];
            if (!item || !result?.hit) continue;

            if (item.kind === "whole") {
              wholeHit = true;
              clientSegmentCache.set(item.key, {
                translatedText: result.translatedText,
                skipped: result.skipped,
                skipReason: result.skipped ? "same_language" : undefined,
                fromCache: true,
                detectedLanguage: result.detectedLanguage,
              });
              break;
            }

            clientSegmentCache.set(item.key, {
              translatedText: result.translatedText,
              skipped: result.skipped,
              skipReason: result.skipped ? "same_language" : undefined,
              fromCache: true,
              detectedLanguage: result.detectedLanguage,
            });
          }

          if (wholeHit) break;
        }

        if (cancelled || !mountedRef.current) return;
        batchLookupDoneKeyRef.current = lookupToken;
        setCheckingCache(false);
        if (wholeHit) {
          setError(null);
        }
        bumpNow();
        setQueueTick((value) => value + 1);
      } catch {
        if (cancelled || !mountedRef.current) return;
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
      completedKeys.length > 0 && completedKeys.every((key) => clientSegmentCache.has(key));

    // Wait for the ~1-2ms local disk cache lookup before dispatching upstream requests on complete phase
    if (
      phase === "complete" &&
      !isForceRefresh &&
      batchLookupDoneKeyRef.current !== lookupToken &&
      !clientSegmentCache.has(wholeKey) &&
      (completedKeys.length <= 1 || !allCompletedCached) &&
      getBoundClient() !== null
    ) {
      return;
    }

    // Path A: Single-paragraph completed reasoning or legacy whole-text cache hit
    if (useWholeTextPath) {
      if (clientSegmentCache.has(wholeKey)) {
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
            failedKeysRef.current.delete(wholeKey);
            clientSegmentCache.set(wholeKey, {
              translatedText: event.translatedText,
              skipped: event.skipped,
              skipReason: event.skipReason,
              fromCache: event.fromCache,
              detectedLanguage: event.detectedLanguage,
            });
            setError(null);
            bumpNow();
          },
          onError: (err) => {
            wholeSubRef.current = null;
            failedKeysRef.current.add(wholeKey);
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
    // Never fire upstream requests while collapsed unless translateCollapsed is enabled.
    if (!allowUpstream) {
      if (activeTimerRef.current !== null) {
        clearTimeout(activeTimerRef.current);
        activeTimerRef.current = null;
      }
      return;
    }

    forceRefreshKeysRef.current.delete(wholeKey);

    // Path B: Progressive paragraph translation (streaming + multi-paragraph completed)
    const plan = planIncrementalTranslation({
      rawText: trimmedText,
      phase,
      profileFingerprint,
      cache: clientSegmentCache,
      lastRequestedActiveLength: lastActiveRequestedLenRef.current,
      mode: settings.mode,
      manualRequested,
      streamWhileThinking: settings.streamWhileThinking,
      streamStyle: effectiveStreamStyle,
      isExpanded,
      translateCollapsed: settings.translateCollapsed,
    });

    // 1. Dispatch missing completed paragraphs with bounded sliding concurrency
    const dispatchIndices = selectParagraphsToDispatch({
      missingIndices: plan.missingCompletedIndices,
      completedKeys: plan.completedKeys,
      inFlightKeys: completedInFlightRef.current,
      failedKeys: failedKeysRef.current,
      maxInFlight: Math.max(1, settings.maxConcurrency),
    });

    for (const index of dispatchIndices) {
      const key = plan.completedKeys[index];
      const paragraphText = plan.completed[index];
      if (!key || !paragraphText) continue;

      const forceRefresh = forceRefreshKeysRef.current.delete(key);
      const contextHint = buildContextHint(plan.completed, index);

      const sub = startStream(
        {
          text: paragraphText,
          contextHint,
          segmentKey: buildSegmentKey(profileFingerprint, index, paragraphText),
          forceRefresh: forceRefresh || undefined,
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
            failedKeysRef.current.delete(key);
            if (index === plan.completed.length - 1) {
              activeFallbackRef.current = "";
              if (liveActiveParagraphIndexRef.current === index) {
                liveActiveParagraphIndexRef.current = null;
              }
            }
            clientSegmentCache.set(key, {
              translatedText: event.translatedText,
              skipped: event.skipped,
              skipReason: event.skipReason,
              fromCache: event.fromCache,
              detectedLanguage: event.detectedLanguage,
            });
            if (failedKeysRef.current.size === 0) {
              setError(null);
            }
            bumpNow();
            setQueueTick((value) => value + 1);
          },
          onError: (err) => {
            completedInFlightRef.current.delete(key);
            failedKeysRef.current.add(key);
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

    // 2. Debounced streaming translation for the active tail paragraph
    if (plan.shouldTranslateActive && plan.active && plan.activeKey) {
      const targetText = plan.active;
      const targetKey = plan.activeKey;
      const tailContextHint = buildContextHint(plan.completed, plan.completed.length);
      const tailIndex = plan.completed.length;

      if (activeTimerRef.current !== null) {
        clearTimeout(activeTimerRef.current);
      }

      activeTimerRef.current = setTimeout(() => {
        activeTimerRef.current = null;
        if (!mountedRef.current) return;
        if (clientSegmentCache.has(targetKey)) return;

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
              liveActiveTextRef.current = event.translatedText;
              activeFallbackRef.current = "";
              liveActiveParagraphIndexRef.current = tailIndex;
              clientSegmentCache.set(targetKey, {
                translatedText: event.translatedText,
                skipped: event.skipped,
                skipReason: event.skipReason,
                fromCache: event.fromCache,
                detectedLanguage: event.detectedLanguage,
              });
              setError(null);
              bumpNow();
            },
            onError: (err) => {
              if (activeStreamingKeyRef.current !== targetKey) return;
              activeSubRef.current = null;
              setError(err);
              bumpNow();
            },
          },
        );
        activeSubRef.current = sub;
        bumpNow();
      }, settings.streamDebounceMs);
    }
  }, [
    trimmedText,
    phase,
    profileFingerprint,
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
    startStream,
    bumpNow,
    scheduleThrottledBump,
  ]);

  const translateNow = useCallback(() => {
    failedKeysRef.current.clear();
    setError(null);
    setManualRequested(true);
    bumpNow();
  }, [bumpNow]);

  const retry = useCallback(() => {
    cleanupAllWork();
    failedKeysRef.current.clear();
    liveCompletedRef.current.clear();
    liveWholeTextRef.current = "";
    forceRefreshKeysRef.current.clear();

    if (wholeKey) {
      clientSegmentCache.delete(wholeKey);
      forceRefreshKeysRef.current.add(wholeKey);
    }
    for (const key of completedKeys) {
      clientSegmentCache.delete(key);
      forceRefreshKeysRef.current.add(key);
    }
    if (partitions.active) {
      clientSegmentCache.delete(buildParagraphCacheKey(profileFingerprint, partitions.active));
    }

    batchLookupDoneKeyRef.current = null;
    setError(null);
    setManualRequested(true);
    setRetryNonce((value) => value + 1);
    setQueueTick((value) => value + 1);
    bumpNow();
  }, [cleanupAllWork, wholeKey, completedKeys, partitions.active, profileFingerprint, bumpNow]);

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
        translateNow,
        retry,
      };
    }

    if (useWholeTextPath) {
      const cachedWhole = clientSegmentCache.get(wholeKey);
      if (cachedWhole) {
        return {
          status: cachedWhole.skipped ? "skipped" : "done",
          translatedText: cachedWhole.translatedText,
          hasTranslation: cachedWhole.translatedText.trim().length > 0,
          skipped: cachedWhole.skipped,
          fromCache: cachedWhole.fromCache,
          error: null,
          progress: null,
          translateNow,
          retry,
        };
      }

      const liveWhole = liveWholeTextRef.current;
      const hasLiveWhole = liveWhole.trim().length > 0;
      if (error && !wholeSubRef.current) {
        return {
          status: "error",
          translatedText: liveWhole,
          hasTranslation: hasLiveWhole,
          skipped: false,
          fromCache: false,
          error,
          progress: null,
          translateNow,
          retry,
        };
      }
      if (wholeSubRef.current) {
        return {
          status: hasLiveWhole ? "streaming" : "translating",
          translatedText: liveWhole,
          hasTranslation: hasLiveWhole,
          skipped: false,
          fromCache: false,
          error: null,
          progress: null,
          translateNow,
          retry,
        };
      }
      return {
        status: checkingCache ? "checking_cache" : "idle",
        translatedText: "",
        hasTranslation: false,
        skipped: false,
        fromCache: false,
        error: null,
        progress: null,
        translateNow,
        retry,
      };
    }

    const activeKey = partitions.active
      ? buildParagraphCacheKey(profileFingerprint, partitions.active)
      : null;

    const assembled = assembleDisplayTranslation({
      completedKeys,
      activeKey,
      cache: clientSegmentCache,
      liveCompletedByKey: liveCompletedRef.current,
      liveActiveText: liveActiveTextRef.current,
      activeFallbackText: activeFallbackRef.current,
      liveActiveParagraphIndex: liveActiveParagraphIndexRef.current,
      inFlightCompletedKeys: completedInFlightRef.current,
    });

    const isBusy =
      completedInFlightRef.current.size > 0 ||
      activeSubRef.current !== null ||
      activeTimerRef.current !== null;

    let cachedCompletedCount = 0;
    let hasPendingUnfailed = false;
    for (const key of completedKeys) {
      if (clientSegmentCache.has(key)) {
        cachedCompletedCount += 1;
      } else if (!failedKeysRef.current.has(key)) {
        hasPendingUnfailed = true;
      }
    }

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
      translateNow,
      retry,
    };
  }, [
    trimmedText,
    useWholeTextPath,
    wholeKey,
    partitions.active,
    profileFingerprint,
    completedKeys,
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
