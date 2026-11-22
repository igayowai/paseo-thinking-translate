import { useRpc, type PluginSubscriptionHandle } from "@getpaseo/plugin/client";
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
  ClientTranslationCache,
  computeProfileFingerprint,
  extractCacheProfile,
  planIncrementalTranslation,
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
}

export interface UseThinkingTranslationResult {
  readonly status: ThinkingTranslationStatus;
  readonly translatedText: string;
  readonly hasTranslation: boolean;
  readonly skipped: boolean;
  readonly fromCache: boolean;
  readonly error: ThinkingTranslationError | null;
  readonly translateNow: () => void;
  readonly retry: () => void;
}

interface ActiveSubscriptionEntry {
  readonly handle: PluginSubscriptionHandle;
  readonly controller: AbortController;
}

type KeyString = string;
type NullableKey = KeyString | null;
type NullableError = ThinkingTranslationError | null;
type SetTimeoutFn = typeof setTimeout;
type NullableTimer = ReturnType<SetTimeoutFn> | null;
type NullableSub = ActiveSubscriptionEntry | null;

const clientSegmentCache = new ClientTranslationCache(500);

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
}: UseThinkingTranslationInput): UseThinkingTranslationResult {
  const lookupCache = useRpc(translationLookupCacheRpc);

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
  const [manualRequested, setManualRequested] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [checkingCache, setCheckingCache] = useState(false);
  const [error, setError] = useState<NullableError>(null);

  const bump = useCallback(() => {
    setRenderTick((value) => value + 1);
  }, []);

  // Track lifecycle across renders without stale closures
  const mountedRef = useRef(true);
  const everStreamedRef = useRef(phase === "streaming");
  if (phase === "streaming") {
    everStreamedRef.current = true;
  }

  const completedInFlightRef = useRef(new Map<KeyString, ActiveSubscriptionEntry>());
  const liveCompletedRef = useRef(new Map<KeyString, KeyString>());
  const failedKeysRef = useRef(new Set<KeyString>());

  const activeSubRef = useRef<NullableSub>(null);
  const activeTimerRef = useRef<NullableTimer>(null);
  const lastActiveRequestedLenRef = useRef(0);
  const lastActiveLaunchAtRef = useRef(0);
  const liveActiveTextRef = useRef("");
  const activeFallbackRef = useRef("");
  const activeStreamingKeyRef = useRef<NullableKey>(null);

  const wholeSubRef = useRef<NullableSub>(null);
  const liveWholeTextRef = useRef("");
  const wholeLookupDoneKeyRef = useRef<NullableKey>(null);
  const forceRefreshPendingRef = useRef(false);
  const prevPhaseRef = useRef(phase);

  const cleanupAllWork = useCallback(() => {
    if (activeTimerRef.current !== null) {
      clearTimeout(activeTimerRef.current);
      activeTimerRef.current = null;
    }
    releaseEntry(activeSubRef.current);
    activeSubRef.current = null;
    activeStreamingKeyRef.current = null;

    releaseEntry(wholeSubRef.current);
    wholeSubRef.current = null;

    for (const entry of completedInFlightRef.current.values()) {
      releaseEntry(entry);
    }
    completedInFlightRef.current.clear();
  }, []);

  // Reset per-profile runtime state when translation settings change
  useEffect(() => {
    cleanupAllWork();
    liveCompletedRef.current.clear();
    failedKeysRef.current.clear();
    lastActiveRequestedLenRef.current = 0;
    lastActiveLaunchAtRef.current = 0;
    liveActiveTextRef.current = "";
    activeFallbackRef.current = "";
    liveWholeTextRef.current = "";
    wholeLookupDoneKeyRef.current = null;
    setError(null);
    setCheckingCache(false);
    bump();
  }, [profileFingerprint, cleanupAllWork, bump]);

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

  // Detect streaming -> complete transition and preserve tail fallback
  useEffect(() => {
    if (prevPhaseRef.current === "streaming" && phase === "complete") {
      if (activeTimerRef.current !== null) {
        clearTimeout(activeTimerRef.current);
        activeTimerRef.current = null;
      }
      if (liveActiveTextRef.current.trim().length > 0) {
        activeFallbackRef.current = liveActiveTextRef.current;
      }
      liveActiveTextRef.current = "";
      releaseEntry(activeSubRef.current);
      activeSubRef.current = null;
      activeStreamingKeyRef.current = null;
      bump();
    }
    prevPhaseRef.current = phase;
  }, [phase, bump]);

  const wholeKey = useMemo(
    () => (trimmedText ? buildParagraphCacheKey(profileFingerprint, trimmedText) : ""),
    [profileFingerprint, trimmedText],
  );

  const partitions = useMemo(
    () => partitionStreamingParagraphs(trimmedText, phase),
    [trimmedText, phase],
  );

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

  const useWholeTextPath =
    phase === "complete" &&
    trimmedText.length > 0 &&
    (!everStreamedRef.current || !hasIncrementalHistory);

  // Main orchestration effect
  useEffect(() => {
    if (!trimmedText) return;

    const allowTranslate = settings.mode === "auto" || manualRequested;

    // Path A: Whole-text lookup + single stream for completed history or non-streamed reasoning
    if (useWholeTextPath) {
      if (clientSegmentCache.has(wholeKey)) {
        setCheckingCache(false);
        return;
      }
      if (wholeSubRef.current) return;
      if (failedKeysRef.current.has(wholeKey)) return;

      const lookupToken = `${wholeKey}::${retryNonce}`;
      const shouldForce = forceRefreshPendingRef.current;

      const launchWholeStream = () => {
        if (!mountedRef.current || wholeSubRef.current || clientSegmentCache.has(wholeKey)) return;
        const forceRefresh = forceRefreshPendingRef.current;
        forceRefreshPendingRef.current = false;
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
              liveWholeTextRef.current = fullText;
              bump();
            },
            onDone: (event) => {
              wholeSubRef.current = null;
              liveWholeTextRef.current = "";
              clientSegmentCache.set(wholeKey, {
                translatedText: event.translatedText,
                skipped: event.skipped,
                skipReason: event.skipReason,
                fromCache: event.fromCache,
                detectedLanguage: event.detectedLanguage,
              });
              setError(null);
              bump();
            },
            onError: (err) => {
              wholeSubRef.current = null;
              failedKeysRef.current.add(wholeKey);
              setError(err);
              bump();
            },
          },
        );
        wholeSubRef.current = sub;
        bump();
      };

      // Silent cache lookup first (in both auto and manual modes) unless forceRefresh
      if (!shouldForce && wholeLookupDoneKeyRef.current !== lookupToken) {
        wholeLookupDoneKeyRef.current = lookupToken;
        let cancelled = false;
        setCheckingCache(true);
        void lookupCache({
          texts: [trimmedText],
          targetLanguage: settings.targetLanguage,
        })
          .then((response) => {
            if (cancelled || !mountedRef.current) return;
            setCheckingCache(false);
            const first = response.results[0];
            if (first?.hit) {
              clientSegmentCache.set(wholeKey, {
                translatedText: first.translatedText,
                skipped: first.skipped,
                skipReason: first.skipped ? "same_language" : undefined,
                fromCache: true,
                detectedLanguage: first.detectedLanguage,
              });
              setError(null);
              bump();
              return;
            }
            if (allowTranslate) {
              launchWholeStream();
            }
          })
          .catch(() => {
            if (cancelled || !mountedRef.current) return;
            setCheckingCache(false);
            if (allowTranslate) {
              launchWholeStream();
            }
          });
        return () => {
          cancelled = true;
        };
      }

      if (allowTranslate) {
        launchWholeStream();
      }
      return;
    }

    // Path B: Incremental paragraph streaming (and finishing remaining tail on complete)
    const plan = planIncrementalTranslation({
      rawText: trimmedText,
      phase,
      profileFingerprint,
      cache: clientSegmentCache,
      lastRequestedActiveLength: lastActiveRequestedLenRef.current,
      mode: settings.mode,
      manualRequested,
      streamWhileThinking: settings.streamWhileThinking,
    });

    // 1. Translate every newly completed paragraph once and lock into cache
    const forceRefreshForCompleted = forceRefreshPendingRef.current;
    let launchedAnyCompleted = false;
    for (const index of plan.missingCompletedIndices) {
      const key = plan.completedKeys[index];
      const paragraphText = plan.completed[index];
      if (!key || !paragraphText) continue;
      if (completedInFlightRef.current.has(key) || failedKeysRef.current.has(key)) {
        continue;
      }

      launchedAnyCompleted = true;
      const contextHint = buildContextHint(plan.completed, index);

      const sub = startStream(
        {
          text: paragraphText,
          contextHint,
          segmentKey: buildSegmentKey(profileFingerprint, index, paragraphText),
          forceRefresh: forceRefreshForCompleted || undefined,
        },
        {
          onDelta: (fullText) => {
            liveCompletedRef.current.set(key, fullText);
            if (index === plan.completed.length - 1) {
              activeFallbackRef.current = "";
            }
            bump();
          },
          onDone: (event) => {
            completedInFlightRef.current.delete(key);
            liveCompletedRef.current.delete(key);
            if (index === plan.completed.length - 1) {
              activeFallbackRef.current = "";
            }
            clientSegmentCache.set(key, {
              translatedText: event.translatedText,
              skipped: event.skipped,
              skipReason: event.skipReason,
              fromCache: event.fromCache,
              detectedLanguage: event.detectedLanguage,
            });
            setError(null);
            bump();
          },
          onError: (err) => {
            completedInFlightRef.current.delete(key);
            failedKeysRef.current.add(key);
            setError(err);
            bump();
          },
        },
      );

      if (sub) {
        completedInFlightRef.current.set(key, sub);
        bump();
      }
    }
    if (launchedAnyCompleted) {
      forceRefreshPendingRef.current = false;
    }

    // 2. Debounced (with max-wait throttle) streaming translation for the active tail paragraph
    if (plan.shouldTranslateActive && plan.active && plan.activeKey) {
      const targetText = plan.active;
      const targetKey = plan.activeKey;
      const tailContextHint = buildContextHint(plan.completed, plan.completed.length);
      const tailIndex = plan.completed.length;

      if (activeTimerRef.current !== null) {
        clearTimeout(activeTimerRef.current);
      }

      const elapsed = lastActiveLaunchAtRef.current > 0 ? Date.now() - lastActiveLaunchAtRef.current : 0;
      const delayMs =
        lastActiveLaunchAtRef.current > 0 && elapsed >= settings.streamDebounceMs && !activeSubRef.current
          ? 0
          : settings.streamDebounceMs;

      activeTimerRef.current = setTimeout(() => {
        activeTimerRef.current = null;
        if (!mountedRef.current) return;
        if (clientSegmentCache.has(targetKey)) return;

        if (liveActiveTextRef.current.trim().length > 0) {
          activeFallbackRef.current = liveActiveTextRef.current;
        }
        liveActiveTextRef.current = "";
        releaseEntry(activeSubRef.current);
        activeSubRef.current = null;

        lastActiveRequestedLenRef.current = targetText.length;
        lastActiveLaunchAtRef.current = Date.now();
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
              activeFallbackRef.current = "";
              bump();
            },
            onDone: (event) => {
              if (activeStreamingKeyRef.current !== targetKey) return;
              activeSubRef.current = null;
              liveActiveTextRef.current = event.translatedText;
              activeFallbackRef.current = "";
              clientSegmentCache.set(targetKey, {
                translatedText: event.translatedText,
                skipped: event.skipped,
                skipReason: event.skipReason,
                fromCache: event.fromCache,
                detectedLanguage: event.detectedLanguage,
              });
              setError(null);
              bump();
            },
            onError: (err) => {
              if (activeStreamingKeyRef.current !== targetKey) return;
              activeSubRef.current = null;
              setError(err);
              bump();
            },
          },
        );
        activeSubRef.current = sub;
        bump();
      }, delayMs);
    }
  }, [
    trimmedText,
    phase,
    profileFingerprint,
    settings.mode,
    settings.targetLanguage,
    settings.streamWhileThinking,
    settings.streamDebounceMs,
    manualRequested,
    retryNonce,
    useWholeTextPath,
    wholeKey,
    lookupCache,
    startStream,
    bump,
  ]);

  const translateNow = useCallback(() => {
    failedKeysRef.current.clear();
    setError(null);
    setManualRequested(true);
    bump();
  }, [bump]);

  const retry = useCallback(() => {
    cleanupAllWork();
    failedKeysRef.current.clear();
    liveCompletedRef.current.clear();
    liveActiveTextRef.current = "";
    activeFallbackRef.current = "";
    liveWholeTextRef.current = "";
    lastActiveRequestedLenRef.current = 0;
    lastActiveLaunchAtRef.current = 0;

    if (wholeKey) {
      clientSegmentCache.delete(wholeKey);
    }
    for (const key of completedKeys) {
      clientSegmentCache.delete(key);
    }
    if (partitions.active) {
      clientSegmentCache.delete(buildParagraphCacheKey(profileFingerprint, partitions.active));
    }

    forceRefreshPendingRef.current = true;
    wholeLookupDoneKeyRef.current = null;
    setError(null);
    setManualRequested(true);
    setRetryNonce((value) => value + 1);
    bump();
  }, [cleanupAllWork, wholeKey, completedKeys, partitions.active, profileFingerprint, bump]);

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
    });

    const isBusy =
      completedInFlightRef.current.size > 0 ||
      activeSubRef.current !== null ||
      activeTimerRef.current !== null;

    const allCompletedReady =
      completedKeys.length > 0 && completedKeys.every((key) => clientSegmentCache.has(key));

    let status: ThinkingTranslationStatus;
    if (error && !isBusy) {
      status = "error";
    } else if (phase === "complete" && allCompletedReady) {
      status = assembled.allSkipped ? "skipped" : "done";
    } else if (isBusy || (phase === "streaming" && (settings.mode === "auto" || manualRequested) && settings.streamWhileThinking)) {
      status = assembled.hasAnyTranslation ? "streaming" : "translating";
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
    settings.mode,
    settings.streamWhileThinking,
    manualRequested,
    checkingCache,
    error,
    renderTick,
    translateNow,
    retry,
  ]);
}
