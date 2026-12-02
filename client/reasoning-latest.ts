export interface ReasoningHighWater {
  readonly timestampMs: number;
  readonly identityKey: string;
  readonly isStreaming: boolean;
}

export interface ReasoningLatestInput {
  readonly agentId: string;
  readonly timestampMs: number;
  readonly identityKey: string;
  readonly isStreaming: boolean;
  readonly agentLastActivityMs?: number | null;
  readonly wasStreaming?: boolean;
}

export interface ReasoningLatestTrackerOptions {
  readonly maxAgents?: number;
  readonly historicalTailWindowMs?: number;
}

export interface ReasoningLatestTracker {
  readonly subscribe: (agentId: string, listener: () => void) => () => void;
  readonly note: (input: ReasoningLatestInput) => boolean;
  readonly isLatest: (input: ReasoningLatestInput) => boolean;
  readonly getHighWater: (agentId: string) => ReasoningHighWater | null;
  readonly clear: () => void;
  readonly flushNotifications: () => void;
}

type AgentId = string;

export const DEFAULT_MAX_AGENTS = 200;
export const DEFAULT_HISTORICAL_TAIL_WINDOW_MS = 60_000;

function normalizeTimestampMs(timestampMs: number): number {
  return Number.isFinite(timestampMs) ? timestampMs : 0;
}

/**
 * Returns true when a completed reasoning item is older than the agent's latest
 * activity tail window, preventing historical reasoning blocks scrolled into a
 * virtualized list from being mistaken for the latest reasoning block.
 */
export function isHistoricalCompletedItem(
  timestampMs: number,
  isStreaming: boolean,
  agentLastActivityMs: number | null | undefined,
  historicalTailWindowMs = DEFAULT_HISTORICAL_TAIL_WINDOW_MS,
): boolean {
  if (isStreaming) return false;
  if (
    typeof agentLastActivityMs !== "number" ||
    !Number.isFinite(agentLastActivityMs) ||
    agentLastActivityMs <= 0
  ) {
    return false;
  }
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return false;
  }
  return agentLastActivityMs - timestampMs > historicalTailWindowMs;
}

/**
 * Monotonic per-agent high-water tracker for reasoning cards.
 * Zero React runtime dependencies so it can be unit-tested directly under `node --test`.
 */
export function createReasoningLatestTracker(
  options?: ReasoningLatestTrackerOptions,
): ReasoningLatestTracker {
  const maxAgents =
    typeof options?.maxAgents === "number" &&
    Number.isFinite(options.maxAgents) &&
    options.maxAgents >= 1
      ? Math.floor(options.maxAgents)
      : DEFAULT_MAX_AGENTS;

  const historicalTailWindowMs =
    typeof options?.historicalTailWindowMs === "number" &&
    Number.isFinite(options.historicalTailWindowMs) &&
    options.historicalTailWindowMs >= 0
      ? options.historicalTailWindowMs
      : DEFAULT_HISTORICAL_TAIL_WINDOW_MS;

  const highWater = new Map<AgentId, ReasoningHighWater>();
  const agentListeners = new Map<AgentId, Set<() => void>>();
  const pendingNotifyAgents = new Set<AgentId>();
  let notifyScheduled = false;
  let clearGeneration = 0;

  function touchHighWater(agentId: string, entry: ReasoningHighWater): void {
    if (highWater.has(agentId)) {
      highWater.delete(agentId);
    }
    highWater.set(agentId, entry);
    while (highWater.size > maxAgents) {
      const oldestKey = highWater.keys().next().value;
      if (oldestKey === undefined) break;
      highWater.delete(oldestKey);
    }
  }

  function flushNotifications(): void {
    notifyScheduled = false;
    if (pendingNotifyAgents.size === 0) return;
    const agentsToNotify = [...pendingNotifyAgents];
    pendingNotifyAgents.clear();
    for (const agentId of agentsToNotify) {
      const listeners = agentListeners.get(agentId);
      if (!listeners || listeners.size === 0) continue;
      for (const listener of [...listeners]) {
        listener();
      }
    }
  }

  function scheduleNotify(agentId: string): void {
    const listeners = agentListeners.get(agentId);
    if (!listeners || listeners.size === 0) return;
    pendingNotifyAgents.add(agentId);
    if (!notifyScheduled) {
      notifyScheduled = true;
      const generation = clearGeneration;
      void Promise.resolve().then(() => {
        if (generation !== clearGeneration) return;
        flushNotifications();
      });
    }
  }

  function subscribe(agentId: string, listener: () => void): () => void {
    let listeners = agentListeners.get(agentId);
    if (!listeners) {
      listeners = new Set<() => void>();
      agentListeners.set(agentId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = agentListeners.get(agentId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        agentListeners.delete(agentId);
      }
    };
  }

  function note(input: ReasoningLatestInput): boolean {
    const { agentId, identityKey, isStreaming, agentLastActivityMs, wasStreaming } = input;
    if (!agentId) return false;

    const timestampMs = normalizeTimestampMs(input.timestampMs);

    if (
      isHistoricalCompletedItem(timestampMs, isStreaming, agentLastActivityMs, historicalTailWindowMs)
    ) {
      return false;
    }

    const prev = highWater.get(agentId);
    if (!prev) {
      touchHighWater(agentId, { timestampMs, identityKey, isStreaming });
      scheduleNotify(agentId);
      return true;
    }

    if (timestampMs > prev.timestampMs) {
      touchHighWater(agentId, { timestampMs, identityKey, isStreaming });
      scheduleNotify(agentId);
      return true;
    }

    if (timestampMs === prev.timestampMs) {
      if (isStreaming) {
        // Streaming strictly beats complete at the same timestamp.
        if (!prev.isStreaming) {
          touchHighWater(agentId, { timestampMs, identityKey, isStreaming: true });
          scheduleNotify(agentId);
          return true;
        }
        // Both streaming at the same timestamp: keep the first locked streaming winner stable.
        touchHighWater(agentId, prev);
        return false;
      }

      if (prev.isStreaming) {
        // An already-completed card mounting while another card streams at the same timestamp
        // must not overwrite the active streaming winner.
        if (wasStreaming === false) {
          touchHighWater(agentId, prev);
          return false;
        }
        touchHighWater(agentId, { timestampMs, identityKey, isStreaming: false });
        scheduleNotify(agentId);
        return true;
      }

      // Both completed with the same timestamp: keep the first locked winner stable.
      touchHighWater(agentId, prev);
      return false;
    }

    // Never regress below the monotonic high-water mark.
    touchHighWater(agentId, prev);
    return false;
  }

  function isLatest(input: ReasoningLatestInput): boolean {
    const timestampMs = normalizeTimestampMs(input.timestampMs);
    if (
      isHistoricalCompletedItem(
        timestampMs,
        input.isStreaming,
        input.agentLastActivityMs,
        historicalTailWindowMs,
      )
    ) {
      return false;
    }

    if (!input.agentId) return false;
    const hw = highWater.get(input.agentId);
    if (!hw) {
      // Before useLayoutEffect commits note() on a fresh agent, treat a non-historical card
      // as provisionally latest so the first frame avoids collapsed -> expanded flicker.
      return true;
    }
    if (timestampMs < hw.timestampMs) return false;
    if (timestampMs > hw.timestampMs) return true;

    // Equal timestamp: streaming strictly beats complete, and equal states match identityKey
    // so two distinct cards are never both considered latest.
    if (input.isStreaming !== hw.isStreaming) {
      return input.isStreaming;
    }
    return hw.identityKey === input.identityKey;
  }

  function getHighWater(agentId: string): ReasoningHighWater | null {
    return highWater.get(agentId) ?? null;
  }

  function clear(): void {
    clearGeneration += 1;
    notifyScheduled = false;
    pendingNotifyAgents.clear();
    highWater.clear();
  }

  return {
    subscribe,
    note,
    isLatest,
    getHighWater,
    clear,
    flushNotifications,
  };
}
