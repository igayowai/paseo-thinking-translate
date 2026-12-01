import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import {
  compatFoldKeysRpc,
  compatStatusRpc,
  type VividCompatStatus,
} from "../shared/contracts.ts";
import type { TranslationSettingsValues } from "../shared/settings.ts";
import { reasoningFoldKey } from "../shared/text.ts";
import { createReasoningLatestTracker } from "./reasoning-latest.ts";

type KeyString = string;
type VoidResult = void;
type AsyncVoid = Promise<VoidResult>;
type SetTimeoutFn = typeof setTimeout;
type TimerHandle = ReturnType<SetTimeoutFn>;
type NullableTimer = TimerHandle | null;

export type ConcreteExpansionMode = "latest" | "never" | "always";

const DEFAULT_VIVID_COMPAT_STATUS: VividCompatStatus = {
  vividInstalled: false,
  vividFoldEnabled: false,
  vividTakeoverScope: null,
  vividThinkingExpansion: null,
};

let boundClient: PluginClientContext | null = null;
let onFoldChangedCallback: (() => void) | null = null;
let bindGeneration = 0;

let compatStatus: VividCompatStatus = DEFAULT_VIVID_COMPAT_STATUS;
const statusListeners = new Set<() => void>();

// Folded reasoning keys aggregated across observed agents
const agentFoldKeys = new Map<KeyString, Set<KeyString>>();
const agentLastFetchAt = new Map<KeyString, number>();
const agentInFlight = new Set<KeyString>();
let allFoldedKeys = new Set<KeyString>();

// Monotonic per-agent latest reasoning tracker (never regresses on unmount)
const reasoningLatestTracker = createReasoningLatestTracker();

function emitStatus(): void {
  for (const listener of statusListeners) {
    listener();
  }
}

function rebuildAllFoldedKeys(): void {
  const next = new Set<KeyString>();
  for (const keySet of agentFoldKeys.values()) {
    for (const key of keySet) {
      next.add(key);
    }
  }
  allFoldedKeys = next;
}

function setsEqual(a: ReadonlySet<KeyString> | undefined, b: ReadonlySet<KeyString>): boolean {
  if (!a) return b.size === 0;
  if (a.size !== b.size) return false;
  for (const item of b) {
    if (!a.has(item)) return false;
  }
  return true;
}

export function getVividCompatStatus(): VividCompatStatus {
  return compatStatus;
}

export function subscribeVividCompatStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

export function useVividCompatStatus(): VividCompatStatus {
  return useSyncExternalStore(
    subscribeVividCompatStatus,
    getVividCompatStatus,
    getVividCompatStatus,
  );
}

export async function refreshVividCompatStatus(): Promise<VividCompatStatus> {
  const client = boundClient;
  const generation = bindGeneration;
  if (!client) return compatStatus;

  try {
    const next = await client.rpc(compatStatusRpc, {});
    if (generation !== bindGeneration) return compatStatus;

    const foldChanged =
      next.vividFoldEnabled !== compatStatus.vividFoldEnabled ||
      next.vividTakeoverScope !== compatStatus.vividTakeoverScope;
    const statusChanged =
      foldChanged ||
      next.vividInstalled !== compatStatus.vividInstalled ||
      next.vividThinkingExpansion !== compatStatus.vividThinkingExpansion;

    compatStatus = next;

    if (statusChanged) {
      emitStatus();
    }

    if (foldChanged) {
      if (!next.vividFoldEnabled) {
        const hadKeys = allFoldedKeys.size > 0;
        agentFoldKeys.clear();
        agentLastFetchAt.clear();
        allFoldedKeys = new Set<KeyString>();
        if (hadKeys) {
          onFoldChangedCallback?.();
        }
      } else {
        // Re-fetch fold keys for currently observed agents
        const agents = [...agentFoldKeys.keys(), ...agentLastFetchAt.keys()];
        const uniqueAgents = new Set<KeyString>(agents);
        for (const agentId of uniqueAgents) {
          requestAgentFoldKeys(agentId, { force: true });
        }
      }
    }
  } catch {
    // Keep previous compat status if RPC fails on older/offline host
  }
  return compatStatus;
}

const FOLD_FETCH_MIN_INTERVAL_MS = 1200;

export function requestAgentFoldKeys(
  agentId: KeyString,
  options?: { readonly force?: boolean },
): void {
  const client = boundClient;
  const generation = bindGeneration;
  if (!client || !agentId || agentId.startsWith("provider:")) return;
  if (!compatStatus.vividFoldEnabled) return;
  if (agentInFlight.has(agentId)) return;

  const now = Date.now();
  const lastFetch = agentLastFetchAt.get(agentId) ?? 0;
  if (!options?.force && now - lastFetch < FOLD_FETCH_MIN_INTERVAL_MS) {
    return;
  }

  agentInFlight.add(agentId);
  agentLastFetchAt.set(agentId, now);

  void client
    .rpc(compatFoldKeysRpc, { agentId })
    .then((result) => {
      agentInFlight.delete(agentId);
      if (generation !== bindGeneration) return;
      const nextSet = new Set<KeyString>(result.foldedKeys);
      const prevSet = agentFoldKeys.get(agentId);
      if (setsEqual(prevSet, nextSet)) return;
      if (nextSet.size === 0) {
        agentFoldKeys.delete(agentId);
      } else {
        agentFoldKeys.set(agentId, nextSet);
      }
      rebuildAllFoldedKeys();
      onFoldChangedCallback?.();
    })
    .catch(() => {
      agentInFlight.delete(agentId);
    });
}

/**
 * Synchronous lookup invoked inside the timeline transformer.
 * Returns true when vivid-activity has folded this reasoning item into a turn summary.
 */
export function shouldYieldToVividFold(text: KeyString): boolean {
  if (!compatStatus.vividFoldEnabled) return false;
  if (allFoldedKeys.size === 0) return false;
  return allFoldedKeys.has(reasoningFoldKey(text));
}

/**
 * Observes vivid-activity fold state for an agent on mount and when reasoning completes.
 */
export function useObserveAgentVividFold(
  agentId: KeyString,
  phase: "streaming" | "complete",
  respectVividFold: boolean,
): void {
  const status = useVividCompatStatus();
  const prevPhaseRef = useRef(phase);
  const prevVividFoldEnabledRef = useRef(status.vividFoldEnabled);
  const followUpTimerRef = useRef<NullableTimer>(null);

  useEffect(() => {
    const wasVividFoldEnabled = prevVividFoldEnabledRef.current;
    prevVividFoldEnabledRef.current = status.vividFoldEnabled;

    if (!respectVividFold || !status.vividFoldEnabled || !agentId) return;

    if (!wasVividFoldEnabled) {
      requestAgentFoldKeys(agentId, { force: true });
      return;
    }

    if (phase === "complete" && agentLastFetchAt.has(agentId)) {
      return;
    }

    requestAgentFoldKeys(agentId);
  }, [agentId, phase, respectVividFold, status.vividFoldEnabled]);

  useEffect(() => {
    const wasStreaming = prevPhaseRef.current === "streaming";
    prevPhaseRef.current = phase;
    if (!wasStreaming || phase !== "complete") return;
    if (!respectVividFold || !status.vividFoldEnabled || !agentId) return;

    requestAgentFoldKeys(agentId, { force: true });
    if (followUpTimerRef.current !== null) {
      clearTimeout(followUpTimerRef.current);
    }
    // Re-check shortly after completion in case the turn seals right after reasoning finishes
    followUpTimerRef.current = setTimeout(() => {
      followUpTimerRef.current = null;
      requestAgentFoldKeys(agentId, { force: true });
    }, 900);
  }, [agentId, phase, respectVividFold, status.vividFoldEnabled]);

  useEffect(() => {
    return () => {
      if (followUpTimerRef.current !== null) {
        clearTimeout(followUpTimerRef.current);
        followUpTimerRef.current = null;
      }
    };
  }, []);
}

/**
 * Tracks reasoning cards per agent with a monotonic high-water mark so only the newest
 * (or currently streaming) reasoning block counts as "latest", without regressing when
 * virtualized timeline lists unmount the latest card during upward scrolling.
 */
export function useIsLatestReasoning(
  agentId: KeyString,
  timestamp: Date,
  isStreaming: boolean,
  text: KeyString,
  agentLastActivityMs?: number | null,
): boolean {
  const timestampMs = Number.isFinite(timestamp.getTime()) ? timestamp.getTime() : 0;
  const identityKey = isStreaming ? "streaming" : reasoningFoldKey(text);

  reasoningLatestTracker.note({
    agentId,
    timestampMs,
    identityKey,
    isStreaming,
    agentLastActivityMs,
  });

  const subscribe = useCallback(
    (listener: () => void) => reasoningLatestTracker.subscribe(agentId, listener),
    [agentId],
  );

  const getSnapshot = useCallback(
    () =>
      reasoningLatestTracker.isLatest({
        agentId,
        timestampMs,
        identityKey,
        isStreaming,
        agentLastActivityMs,
      }),
    [agentId, timestampMs, identityKey, isStreaming, agentLastActivityMs],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Resolves the concrete expansion strategy ("latest" | "never" | "always")
 * from plugin settings and vivid-activity status.
 */
export function resolveEffectiveExpansionMode(
  settings: Pick<TranslationSettingsValues, "expansionMode" | "defaultCollapsed">,
  vividStatus: Pick<VividCompatStatus, "vividInstalled" | "vividThinkingExpansion">,
): ConcreteExpansionMode {
  if (settings.expansionMode !== "auto") {
    return settings.expansionMode;
  }
  if (settings.defaultCollapsed) {
    return "never";
  }
  if (vividStatus.vividInstalled && vividStatus.vividThinkingExpansion) {
    return vividStatus.vividThinkingExpansion;
  }
  return "latest";
}

export function shouldExpandReasoningCard(input: {
  readonly effectiveMode: ConcreteExpansionMode;
  readonly isStreaming: boolean;
  readonly isLatest: boolean;
  readonly expandWhileStreaming: boolean;
}): boolean {
  if (input.isStreaming && input.expandWhileStreaming) {
    return true;
  }
  if (input.effectiveMode === "always") {
    return true;
  }
  if (input.effectiveMode === "never") {
    return false;
  }
  return input.isStreaming || input.isLatest;
}

/**
 * Binds vivid-activity compatibility state to the client lifecycle, observing
 * settings changes so fold status stays synchronized across reloads and edits.
 */
export function bindVividCompat(
  client: PluginClientContext,
  onFoldKeysChanged: () => void,
): () => void {
  bindGeneration += 1;
  const generation = bindGeneration;
  boundClient = client;
  onFoldChangedCallback = onFoldKeysChanged;

  const abortController = new AbortController();
  let releaseObservation: (() => VoidResult | AsyncVoid) | null = null;

  void refreshVividCompatStatus();

  try {
    const observeEvents = client.paseo?.observeEvents;
    if (typeof observeEvents === "function") {
      const observation = observeEvents.call(
        client.paseo,
        ["status.plugin_settings_changed"],
        { signal: abortController.signal },
      );
      observation.subscribe({
        snapshot: () => {
          if (generation === bindGeneration) {
            void refreshVividCompatStatus();
          }
        },
        update: (message) => {
          if (generation !== bindGeneration) return;
          if (message.type !== "status") return;
          if (message.payload.status !== "plugin_settings_changed") return;
          const pluginId = message.payload.pluginId;
          if (typeof pluginId === "string" && pluginId !== "vivid-activity") {
            return;
          }
          void refreshVividCompatStatus();
        },
      });
      releaseObservation = () => observation.release();
    }
  } catch {
    // Older hosts without observeEvents fall back to mount-time RPC reads
  }

  return () => {
    abortController.abort();
    if (releaseObservation) {
      void Promise.resolve(releaseObservation()).catch(() => {});
      releaseObservation = null;
    }
    if (generation === bindGeneration) {
      boundClient = null;
      onFoldChangedCallback = null;
      bindGeneration += 1;
      compatStatus = DEFAULT_VIVID_COMPAT_STATUS;
      agentFoldKeys.clear();
      agentLastFetchAt.clear();
      agentInFlight.clear();
      allFoldedKeys = new Set<KeyString>();
      reasoningLatestTracker.clear();
    }
  };
}
