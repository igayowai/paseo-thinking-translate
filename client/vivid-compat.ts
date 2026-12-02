import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import {
  compatFoldKeysRpc,
  compatStatusRpc,
  type VividCompatStatus,
} from "../shared/contracts.ts";
import type { TranslationSettingsValues } from "../shared/settings.ts";
import { reasoningFoldKey } from "../shared/text.ts";
import {
  createReasoningLatestTracker,
  type ReasoningLatestTracker,
} from "./reasoning-latest.ts";

type KeyString = string;
type VoidResult = void;
type AsyncVoid = Promise<VoidResult>;
type SetTimeoutFn = typeof setTimeout;
type TimerHandle = ReturnType<SetTimeoutFn>;
type NullableTimer = TimerHandle | null;

export type ConcreteExpansionMode = "latest" | "never" | "always";

export const MAX_FOLD_TRACKED_AGENTS = 30;
export const FOLD_AGENT_TTL_MS = 10 * 60_000;
const FOLD_FETCH_MIN_INTERVAL_MS = 1200;

const DEFAULT_VIVID_COMPAT_STATUS: VividCompatStatus = {
  vividInstalled: false,
  vividFoldEnabled: false,
  vividTakeoverScope: null,
  vividThinkingExpansion: null,
};

interface AgentFoldEntry {
  readonly keys: Set<KeyString>;
  updatedAt: number;
}

export interface VividCompatStoreOptions {
  readonly maxTrackedAgents?: number;
  readonly agentTtlMs?: number;
  readonly minFetchIntervalMs?: number;
  readonly now?: () => number;
}

export interface VividCompatStore {
  readonly latestTracker: ReasoningLatestTracker;
  getStatus(): VividCompatStatus;
  subscribeStatus(listener: () => void): () => void;
  refreshStatus(): Promise<VividCompatStatus>;
  requestAgentFoldKeys(agentId: KeyString, options?: { readonly force?: boolean }): Promise<boolean>;
  shouldYieldToVividFold(text: KeyString): boolean;
  observeAgent(agentId: KeyString): () => void;
  hasFetchedAgent(agentId: KeyString): boolean;
  getTrackedAgentCount(): number;
  bind(client: PluginClientContext, onFoldKeysChanged: () => void): () => void;
  dispose(): void;
}

function setsEqual(a: ReadonlySet<KeyString> | undefined, b: ReadonlySet<KeyString>): boolean {
  if (!a) return b.size === 0;
  if (a.size !== b.size) return false;
  for (const item of b) {
    if (!a.has(item)) return false;
  }
  return true;
}

export function createVividCompatStore(
  initialClient?: PluginClientContext,
  initialOnFoldKeysChanged?: () => void,
  options?: VividCompatStoreOptions,
): VividCompatStore {
  const maxTrackedAgents = Math.max(1, options?.maxTrackedAgents ?? MAX_FOLD_TRACKED_AGENTS);
  const agentTtlMs = Math.max(1000, options?.agentTtlMs ?? FOLD_AGENT_TTL_MS);
  const minFetchIntervalMs = Math.max(0, options?.minFetchIntervalMs ?? FOLD_FETCH_MIN_INTERVAL_MS);
  const getNow = options?.now ?? (() => Date.now());

  let boundClient: PluginClientContext | null = null;
  let onFoldChangedCallback: (() => void) | null = null;
  let bindGeneration = 0;
  let statusRefreshSeq = 0;
  let activeUnbind: (() => void) | null = null;

  let compatStatus: VividCompatStatus = DEFAULT_VIVID_COMPAT_STATUS;
  const statusListeners = new Set<() => void>();

  // Folded reasoning keys tracked per agent with observer refcounting + LRU + TTL pruning
  const agentFoldKeys = new Map<KeyString, AgentFoldEntry>();
  const agentLastFetchAt = new Map<KeyString, number>();
  const agentInFlight = new Set<KeyString>();
  const agentObservers = new Map<KeyString, number>();
  let allFoldedKeys = new Set<KeyString>();

  // Monotonic per-agent latest reasoning tracker (never regresses on unmount)
  const latestTracker = createReasoningLatestTracker();

  function emitStatus(): void {
    for (const listener of [...statusListeners]) {
      listener();
    }
  }

  function rebuildAllFoldedKeys(): void {
    const next = new Set<KeyString>();
    for (const entry of agentFoldKeys.values()) {
      for (const key of entry.keys) {
        next.add(key);
      }
    }
    allFoldedKeys = next;
  }

  function pruneTrackedAgents(): boolean {
    const now = getNow();
    let changed = false;

    // 1. Expire stale unobserved entries
    for (const [agentId, entry] of [...agentFoldKeys.entries()]) {
      if ((agentObservers.get(agentId) ?? 0) === 0 && now - entry.updatedAt > agentTtlMs) {
        agentFoldKeys.delete(agentId);
        agentLastFetchAt.delete(agentId);
        changed = true;
      }
    }
    for (const [agentId, fetchedAt] of [...agentLastFetchAt.entries()]) {
      if ((agentObservers.get(agentId) ?? 0) === 0 && now - fetchedAt > agentTtlMs) {
        agentLastFetchAt.delete(agentId);
      }
    }

    // 2. Enforce LRU cap on agentFoldKeys (prefer evicting unobserved agents first)
    while (agentFoldKeys.size > maxTrackedAgents) {
      let victim: KeyString | undefined;
      for (const agentId of agentFoldKeys.keys()) {
        if ((agentObservers.get(agentId) ?? 0) === 0) {
          victim = agentId;
          break;
        }
      }
      if (victim === undefined) {
        victim = agentFoldKeys.keys().next().value;
      }
      if (victim === undefined) break;
      agentFoldKeys.delete(victim);
      agentLastFetchAt.delete(victim);
      changed = true;
    }

    // 3. Enforce LRU cap on agentLastFetchAt
    const maxFetchTimestamps = maxTrackedAgents * 2;
    while (agentLastFetchAt.size > maxFetchTimestamps) {
      let victim: KeyString | undefined;
      for (const agentId of agentLastFetchAt.keys()) {
        if ((agentObservers.get(agentId) ?? 0) === 0 && !agentFoldKeys.has(agentId)) {
          victim = agentId;
          break;
        }
      }
      if (victim === undefined) {
        victim = agentLastFetchAt.keys().next().value;
      }
      if (victim === undefined) break;
      agentLastFetchAt.delete(victim);
    }

    if (changed) {
      rebuildAllFoldedKeys();
    }
    return changed;
  }

  function touchAgentFoldEntry(agentId: KeyString, keys: Set<KeyString>, now: number): void {
    agentFoldKeys.delete(agentId);
    agentFoldKeys.set(agentId, { keys, updatedAt: now });
  }

  function touchLastFetchAt(agentId: KeyString, now: number): void {
    agentLastFetchAt.delete(agentId);
    agentLastFetchAt.set(agentId, now);
  }

  function getStatus(): VividCompatStatus {
    return compatStatus;
  }

  function subscribeStatus(listener: () => void): () => void {
    statusListeners.add(listener);
    return () => {
      statusListeners.delete(listener);
    };
  }

  async function refreshStatus(): Promise<VividCompatStatus> {
    const client = boundClient;
    const generation = bindGeneration;
    if (!client) return compatStatus;

    statusRefreshSeq += 1;
    const seq = statusRefreshSeq;

    try {
      const next = await client.rpc(compatStatusRpc, {});
      if (generation !== bindGeneration || seq !== statusRefreshSeq) return compatStatus;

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
          const uniqueAgents = new Set<KeyString>([
            ...agentObservers.keys(),
            ...agentFoldKeys.keys(),
            ...agentLastFetchAt.keys(),
          ]);
          for (const agentId of uniqueAgents) {
            void requestAgentFoldKeys(agentId, { force: true });
          }
        }
      }
    } catch {
      // Keep previous compat status if RPC fails on older/offline host
    }
    return compatStatus;
  }

  async function requestAgentFoldKeys(
    agentId: KeyString,
    requestOptions?: { readonly force?: boolean },
  ): Promise<boolean> {
    const client = boundClient;
    const generation = bindGeneration;
    if (!client || !agentId || agentId.startsWith("provider:")) return false;
    if (!compatStatus.vividFoldEnabled) return false;
    if (agentInFlight.has(agentId)) return false;

    const now = getNow();
    const lastFetch = agentLastFetchAt.get(agentId) ?? 0;
    if (!requestOptions?.force && lastFetch > 0 && now - lastFetch < minFetchIntervalMs) {
      return false;
    }

    agentInFlight.add(agentId);

    try {
      const result = await client.rpc(compatFoldKeysRpc, { agentId });
      agentInFlight.delete(agentId);
      if (generation !== bindGeneration) return false;

      // Record fetch timestamp ONLY after RPC succeeds so failed fetches can retry immediately.
      const completedAt = getNow();
      touchLastFetchAt(agentId, completedAt);

      const nextSet = new Set<KeyString>(result.foldedKeys);
      const prevEntry = agentFoldKeys.get(agentId);
      const changed = !setsEqual(prevEntry?.keys, nextSet);
      if (nextSet.size === 0) {
        agentFoldKeys.delete(agentId);
      } else {
        touchAgentFoldEntry(agentId, nextSet, completedAt);
      }
      const pruned = pruneTrackedAgents();
      if (changed || pruned) {
        rebuildAllFoldedKeys();
        onFoldChangedCallback?.();
      }
      return true;
    } catch {
      agentInFlight.delete(agentId);
      return false;
    }
  }

  function shouldYieldToVividFold(text: KeyString): boolean {
    if (!compatStatus.vividFoldEnabled) return false;
    if (allFoldedKeys.size === 0) return false;
    return allFoldedKeys.has(reasoningFoldKey(text));
  }

  function observeAgent(agentId: KeyString): () => void {
    if (!agentId) return () => {};
    agentObservers.set(agentId, (agentObservers.get(agentId) ?? 0) + 1);
    const existing = agentFoldKeys.get(agentId);
    if (existing) {
      touchAgentFoldEntry(agentId, existing.keys, getNow());
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = agentObservers.get(agentId) ?? 0;
      if (count <= 1) {
        agentObservers.delete(agentId);
        if (pruneTrackedAgents()) {
          onFoldChangedCallback?.();
        }
      } else {
        agentObservers.set(agentId, count - 1);
      }
    };
  }

  function hasFetchedAgent(agentId: KeyString): boolean {
    return agentLastFetchAt.has(agentId);
  }

  function getTrackedAgentCount(): number {
    return agentFoldKeys.size;
  }

  function bind(client: PluginClientContext, onFoldKeysChanged: () => void): () => void {
    if (activeUnbind) {
      const prev = activeUnbind;
      activeUnbind = null;
      prev();
    }

    bindGeneration += 1;
    statusRefreshSeq += 1;
    const generation = bindGeneration;
    boundClient = client;
    onFoldChangedCallback = onFoldKeysChanged;

    const abortController = new AbortController();
    let releaseObservation: (() => VoidResult | AsyncVoid) | null = null;

    void refreshStatus();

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
              void refreshStatus();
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
            void refreshStatus();
          },
        });
        releaseObservation = () => observation.release();
      }
    } catch {
      // Older hosts without observeEvents fall back to mount-time RPC reads
    }

    const unbind = () => {
      abortController.abort();
      if (releaseObservation) {
        void Promise.resolve(releaseObservation()).catch(() => {});
        releaseObservation = null;
      }
      if (generation === bindGeneration) {
        boundClient = null;
        onFoldChangedCallback = null;
        bindGeneration += 1;
        statusRefreshSeq += 1;
        compatStatus = DEFAULT_VIVID_COMPAT_STATUS;
        agentFoldKeys.clear();
        agentLastFetchAt.clear();
        agentInFlight.clear();
        agentObservers.clear();
        allFoldedKeys = new Set<KeyString>();
        latestTracker.clear();
        if (activeUnbind === unbind) {
          activeUnbind = null;
        }
      }
    };

    activeUnbind = unbind;
    return unbind;
  }

  function dispose(): void {
    if (activeUnbind) {
      const unbind = activeUnbind;
      activeUnbind = null;
      unbind();
    } else {
      agentFoldKeys.clear();
      agentLastFetchAt.clear();
      agentInFlight.clear();
      agentObservers.clear();
      allFoldedKeys = new Set<KeyString>();
      latestTracker.clear();
    }
  }

  if (initialClient) {
    bind(initialClient, initialOnFoldKeysChanged ?? (() => {}));
  }

  return {
    latestTracker,
    getStatus,
    subscribeStatus,
    refreshStatus,
    requestAgentFoldKeys,
    shouldYieldToVividFold,
    observeAgent,
    hasFetchedAgent,
    getTrackedAgentCount,
    bind,
    dispose,
  };
}

export const defaultVividCompatStore: VividCompatStore = createVividCompatStore();

let nextStreamingCardId = 0;

export function getVividCompatStatus(): VividCompatStatus {
  return defaultVividCompatStore.getStatus();
}

export function subscribeVividCompatStatus(listener: () => void): () => void {
  return defaultVividCompatStore.subscribeStatus(listener);
}

export function useVividCompatStatus(
  store: VividCompatStore = defaultVividCompatStore,
): VividCompatStatus {
  const subscribe = useCallback((listener: () => void) => store.subscribeStatus(listener), [store]);
  const getSnapshot = useCallback(() => store.getStatus(), [store]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function refreshVividCompatStatus(): Promise<VividCompatStatus> {
  return defaultVividCompatStore.refreshStatus();
}

export function requestAgentFoldKeys(
  agentId: KeyString,
  options?: { readonly force?: boolean },
): void {
  void defaultVividCompatStore.requestAgentFoldKeys(agentId, options);
}

/**
 * Synchronous lookup invoked inside the timeline transformer.
 * Returns true when vivid-activity has folded this reasoning item into a turn summary.
 */
export function shouldYieldToVividFold(text: KeyString): boolean {
  return defaultVividCompatStore.shouldYieldToVividFold(text);
}

/**
 * Observes vivid-activity fold state for an agent on mount, when reasoning completes,
 * and when the agent finishes a running turn (catching tool calls lasting > 900ms).
 */
export function useObserveAgentVividFold(
  agentId: KeyString,
  phase: "streaming" | "complete",
  respectVividFold: boolean,
  agentRunning?: boolean,
  store: VividCompatStore = defaultVividCompatStore,
): void {
  const status = useVividCompatStatus(store);
  const prevPhaseRef = useRef(phase);
  const prevVividFoldEnabledRef = useRef(status.vividFoldEnabled);
  const prevAgentRunningRef = useRef<boolean | undefined>(agentRunning);
  const followUpTimerRef = useRef<NullableTimer>(null);

  useEffect(() => {
    if (!agentId) return;
    return store.observeAgent(agentId);
  }, [store, agentId]);

  useEffect(() => {
    const wasVividFoldEnabled = prevVividFoldEnabledRef.current;
    prevVividFoldEnabledRef.current = status.vividFoldEnabled;

    if (!respectVividFold || !status.vividFoldEnabled || !agentId) return;

    if (!wasVividFoldEnabled) {
      void store.requestAgentFoldKeys(agentId, { force: true });
      return;
    }

    if (phase === "complete" && store.hasFetchedAgent(agentId)) {
      return;
    }

    void store.requestAgentFoldKeys(agentId);
  }, [store, agentId, phase, respectVividFold, status.vividFoldEnabled]);

  useEffect(() => {
    const wasStreaming = prevPhaseRef.current === "streaming";
    prevPhaseRef.current = phase;
    if (!wasStreaming || phase !== "complete") return;
    if (!respectVividFold || !status.vividFoldEnabled || !agentId) return;

    void store.requestAgentFoldKeys(agentId, { force: true });
    if (followUpTimerRef.current !== null) {
      clearTimeout(followUpTimerRef.current);
    }
    // Re-check shortly after completion in case the turn seals right after reasoning finishes
    followUpTimerRef.current = setTimeout(() => {
      followUpTimerRef.current = null;
      void store.requestAgentFoldKeys(agentId, { force: true });
    }, 900);
  }, [store, agentId, phase, respectVividFold, status.vividFoldEnabled]);

  // Also force-check fold keys whenever an agent finishes running (e.g. after long tool calls > 900ms)
  useEffect(() => {
    const wasRunning = prevAgentRunningRef.current === true;
    prevAgentRunningRef.current = agentRunning;
    if (!wasRunning || agentRunning !== false) return;
    if (!respectVividFold || !status.vividFoldEnabled || !agentId) return;

    void store.requestAgentFoldKeys(agentId, { force: true });
  }, [store, agentId, agentRunning, respectVividFold, status.vividFoldEnabled]);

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
 * Writes happen in useLayoutEffect so React 19 concurrent renders stay pure.
 */
export function useIsLatestReasoning(
  agentId: KeyString,
  timestamp: Date,
  isStreaming: boolean,
  text: KeyString,
  agentLastActivityMs?: number | null,
  store: VividCompatStore = defaultVividCompatStore,
): boolean {
  const timestampMs = Number.isFinite(timestamp.getTime()) ? timestamp.getTime() : 0;
  const streamingIdRef = useRef<KeyString | null>(null);
  if (streamingIdRef.current === null) {
    nextStreamingCardId += 1;
    streamingIdRef.current = `streaming:${nextStreamingCardId}`;
  }

  const completedFoldKey = useMemo(
    () => (isStreaming ? "" : reasoningFoldKey(text)),
    [isStreaming, text],
  );
  const identityKey = isStreaming ? streamingIdRef.current : completedFoldKey;
  const wasStreamingRef = useRef(isStreaming);

  useLayoutEffect(() => {
    const wasStreaming = wasStreamingRef.current;
    wasStreamingRef.current = isStreaming;
    store.latestTracker.note({
      agentId,
      timestampMs,
      identityKey,
      isStreaming,
      agentLastActivityMs,
      wasStreaming,
    });
  }, [store, agentId, timestampMs, identityKey, isStreaming, agentLastActivityMs]);

  const subscribe = useCallback(
    (listener: () => void) => store.latestTracker.subscribe(agentId, listener),
    [store, agentId],
  );

  const getSnapshot = useCallback(
    () =>
      store.latestTracker.isLatest({
        agentId,
        timestampMs,
        identityKey,
        isStreaming,
        agentLastActivityMs,
      }),
    [store, agentId, timestampMs, identityKey, isStreaming, agentLastActivityMs],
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
 * Binds default vivid-activity compatibility state to the client lifecycle, observing
 * settings changes so fold status stays synchronized across reloads and edits.
 */
export function bindVividCompat(
  client: PluginClientContext,
  onFoldKeysChanged: () => void,
): () => void {
  return defaultVividCompatStore.bind(client, onFoldKeysChanged);
}
