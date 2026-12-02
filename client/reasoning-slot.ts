import type { PluginTheme } from "@getpaseo/plugin";
import type { ComponentType, ReactNode } from "react";

export const REASONING_BODY_SLOT_SYMBOL = Symbol.for(
  "paseo.vividActivity.reasoningBodySlot.v1",
);

export const SLOT_INSTANCES_SYMBOL = Symbol.for(
  "paseo.thinkingTranslate.slotInstances.v1",
);

export interface ReasoningBodyRenderOverride {
  readonly text?: string;
  readonly phase?: "streaming" | "complete";
}

export interface ReasoningBodySlotProps {
  readonly agentId: string;
  readonly text: string;
  readonly phase: "streaming" | "complete";
  readonly theme: PluginTheme;
  readonly host?: {
    readonly id: string;
    readonly label: string;
  };
  readonly layout: {
    readonly compact: boolean;
    readonly platform: "ios" | "android" | "web";
  };
  readonly timestamp: Date;
  readonly renderDefault: (override?: ReasoningBodyRenderOverride) => ReactNode;
}

export interface ReasoningBodySlotProvider {
  readonly id: string;
  readonly priority?: number;
  readonly hostId?: string;
  readonly instanceId?: string;
  readonly Component: ComponentType<ReasoningBodySlotProps>;
}

export interface ReasoningBodySlotInstanceQuery {
  readonly providerId: string;
  readonly hostId?: string;
  readonly instanceId?: string;
}

export interface ReasoningBodySlotRegistry {
  readonly version: 1;
  registerHost(hostId: string, scopeHostId?: string): () => void;
  hasActiveHost(scopeHostId?: string): boolean;
  registerProvider(provider: ReasoningBodySlotProvider): () => void;
  getActiveProvider(scopeHostId?: string): ReasoningBodySlotProvider | null;
  subscribe(listener: () => void): () => void;
  canUseSlotForInstance?(input: ReasoningBodySlotInstanceQuery): boolean;
}

type KeyString = string;
type SlotListener = () => void;

interface HostCountEntry {
  readonly id: KeyString;
  readonly scopeHostId: KeyString | null;
  count: number;
}

interface ProviderEntry {
  readonly provider: ReasoningBodySlotProvider;
  readonly seq: number;
}

function normalizeScopeHostId(scopeHostId?: string): string | null {
  const trimmed = scopeHostId?.trim();
  return trimmed ? trimmed : null;
}

function hostEntryKey(id: string, scopeHostId: string | null): string {
  return `${id}\u0000${scopeHostId ?? ""}`;
}

function isValidRegistry(candidate: unknown): candidate is ReasoningBodySlotRegistry {
  if (!candidate || typeof candidate !== "object") return false;
  const record = candidate as Record<PropertyKey, unknown>;
  return (
    record.version === 1 &&
    typeof record.registerHost === "function" &&
    typeof record.hasActiveHost === "function" &&
    typeof record.registerProvider === "function" &&
    typeof record.getActiveProvider === "function" &&
    typeof record.subscribe === "function"
  );
}

export function createReasoningBodySlotRegistry(): ReasoningBodySlotRegistry {
  const hostCounts = new Map<KeyString, HostCountEntry>();
  const providers = new Map<symbol, ProviderEntry>();
  const listeners = new Set<SlotListener>();
  let nextProviderSeq = 0;

  const notify = () => {
    for (const listener of [...listeners]) {
      listener();
    }
  };

  const hasRawHostForScope = (scopeHostId: string | null): boolean => {
    for (const entry of hostCounts.values()) {
      if (entry.count > 0 && entry.scopeHostId === scopeHostId) {
        return true;
      }
    }
    return false;
  };

  const countUnscopedInstancesForProvider = (providerId: string): number => {
    const distinctInstances = new Set<string>();
    for (const entry of providers.values()) {
      if (
        entry.provider.id === providerId &&
        !normalizeScopeHostId(entry.provider.hostId) &&
        entry.provider.instanceId
      ) {
        distinctInstances.add(entry.provider.instanceId);
      }
    }
    return distinctInstances.size;
  };

  const hasAmbiguousUnscopedProviders = (): boolean => {
    const byProvider = new Map<string, Set<string>>();
    for (const entry of providers.values()) {
      if (normalizeScopeHostId(entry.provider.hostId) || !entry.provider.instanceId) {
        continue;
      }
      let instances = byProvider.get(entry.provider.id);
      if (!instances) {
        instances = new Set<string>();
        byProvider.set(entry.provider.id, instances);
      }
      instances.add(entry.provider.instanceId);
      if (instances.size >= 2) {
        return true;
      }
    }
    return false;
  };

  const hasActiveHost = (scopeHostId?: string): boolean => {
    const normalizedScope = normalizeScopeHostId(scopeHostId);
    if (normalizedScope !== null) {
      return hasRawHostForScope(normalizedScope);
    }
    if (!hasRawHostForScope(null)) {
      return false;
    }
    return !hasAmbiguousUnscopedProviders();
  };

  const canUseSlotForInstance = (input: ReasoningBodySlotInstanceQuery): boolean => {
    const normalizedScope = normalizeScopeHostId(input.hostId);
    if (normalizedScope !== null) {
      return hasRawHostForScope(normalizedScope);
    }
    if (!hasRawHostForScope(null)) {
      return false;
    }
    return countUnscopedInstancesForProvider(input.providerId) < 2;
  };

  return {
    version: 1,

    registerHost(hostId: string, scopeHostId?: string): () => void {
      const normalizedScope = normalizeScopeHostId(scopeHostId);
      const mapKey = hostEntryKey(hostId, normalizedScope);
      const hadActive = hasRawHostForScope(normalizedScope);
      const existing = hostCounts.get(mapKey);
      if (existing) {
        existing.count += 1;
      } else {
        hostCounts.set(mapKey, { id: hostId, scopeHostId: normalizedScope, count: 1 });
      }
      let released = false;

      if (!hadActive && hasRawHostForScope(normalizedScope)) {
        notify();
      }

      return () => {
        if (released) return;
        released = true;
        const current = hostCounts.get(mapKey);
        if (!current) return;
        const wasActive = hasRawHostForScope(normalizedScope);
        if (current.count <= 1) {
          hostCounts.delete(mapKey);
        } else {
          current.count -= 1;
        }
        if (wasActive !== hasRawHostForScope(normalizedScope)) {
          notify();
        }
      };
    },

    hasActiveHost,

    canUseSlotForInstance,

    registerProvider(provider: ReasoningBodySlotProvider): () => void {
      const token = Symbol(provider.instanceId ?? provider.id);
      nextProviderSeq += 1;
      providers.set(token, { provider, seq: nextProviderSeq });
      let released = false;
      notify();

      return () => {
        if (released) return;
        released = true;
        if (providers.delete(token)) {
          notify();
        }
      };
    },

    getActiveProvider(scopeHostId?: string): ReasoningBodySlotProvider | null {
      if (providers.size === 0) return null;
      const normalizedScope = normalizeScopeHostId(scopeHostId);
      let winner: ProviderEntry | null = null;
      for (const candidate of providers.values()) {
        const candidateScope = normalizeScopeHostId(candidate.provider.hostId);
        if (normalizedScope !== null) {
          if (candidateScope !== normalizedScope) continue;
        } else {
          if (candidateScope !== null) continue;
          if (
            candidate.provider.instanceId &&
            countUnscopedInstancesForProvider(candidate.provider.id) >= 2
          ) {
            continue;
          }
        }
        if (!winner) {
          winner = candidate;
          continue;
        }
        const candidatePriority = candidate.provider.priority ?? 0;
        const winnerPriority = winner.provider.priority ?? 0;
        if (
          candidatePriority > winnerPriority ||
          (candidatePriority === winnerPriority && candidate.provider.id < winner.provider.id) ||
          (candidatePriority === winnerPriority &&
            candidate.provider.id === winner.provider.id &&
            candidate.seq > winner.seq)
        ) {
          winner = candidate;
        }
      }
      return winner?.provider ?? null;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      let unsubscribed = false;
      return () => {
        if (unsubscribed) return;
        unsubscribed = true;
        listeners.delete(listener);
      };
    },
  };
}

// Cross-bundle shared tracker on globalThis for multi-host v1 safety when separate client
// closures run per host and an external older v1 registry lacks `canUseSlotForInstance`.
interface GlobalSlotInstancesState {
  readonly version: 1;
  readonly unscopedInstances: Map<KeyString, Set<KeyString>>;
  readonly listeners: Set<SlotListener>;
  nextInstanceSeq: number;
}

function isValidSlotInstancesState(candidate: unknown): candidate is GlobalSlotInstancesState {
  if (!candidate || typeof candidate !== "object") return false;
  const record = candidate as Record<PropertyKey, unknown>;
  return (
    record.version === 1 &&
    record.unscopedInstances instanceof Map &&
    record.listeners instanceof Set &&
    typeof record.nextInstanceSeq === "number"
  );
}

function getGlobalSlotInstancesState(): GlobalSlotInstancesState {
  const hostGlobal = globalThis as Record<PropertyKey, unknown>;
  const existing = hostGlobal[SLOT_INSTANCES_SYMBOL];
  if (isValidSlotInstancesState(existing)) {
    return existing;
  }
  const created: GlobalSlotInstancesState = {
    version: 1,
    unscopedInstances: new Map<KeyString, Set<KeyString>>(),
    listeners: new Set<SlotListener>(),
    nextInstanceSeq: 0,
  };
  hostGlobal[SLOT_INSTANCES_SYMBOL] = created;
  return created;
}

function notifyLocalInstanceListeners(): void {
  const { listeners } = getGlobalSlotInstancesState();
  for (const listener of [...listeners]) {
    listener();
  }
}

export function allocateSlotInstanceId(prefix = "paseo-thinking-translate"): string {
  const state = getGlobalSlotInstancesState();
  state.nextInstanceSeq += 1;
  return `${prefix}:${state.nextInstanceSeq}`;
}

export function trackLocalSlotInstance(
  providerId: string,
  instanceId: string,
  hostId?: string,
): () => void {
  if (normalizeScopeHostId(hostId) !== null) {
    return () => {};
  }
  const { unscopedInstances } = getGlobalSlotInstancesState();
  let set = unscopedInstances.get(providerId);
  if (!set) {
    set = new Set<string>();
    unscopedInstances.set(providerId, set);
  }
  const prevSize = set.size;
  set.add(instanceId);
  if (set.size !== prevSize) {
    notifyLocalInstanceListeners();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = getGlobalSlotInstancesState().unscopedInstances.get(providerId);
    if (!current) return;
    if (current.delete(instanceId)) {
      if (current.size === 0) {
        getGlobalSlotInstancesState().unscopedInstances.delete(providerId);
      }
      notifyLocalInstanceListeners();
    }
  };
}

export function subscribeLocalSlotInstances(listener: () => void): () => void {
  const { listeners } = getGlobalSlotInstancesState();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function countLocalUnscopedSlotInstances(providerId: string): number {
  return getGlobalSlotInstancesState().unscopedInstances.get(providerId)?.size ?? 0;
}

export function canUseSlotForInstance(
  registry: ReasoningBodySlotRegistry,
  input: ReasoningBodySlotInstanceQuery,
): boolean {
  const normalizedScope = normalizeScopeHostId(input.hostId);
  if (normalizedScope === null && countLocalUnscopedSlotInstances(input.providerId) >= 2) {
    return false;
  }
  if (typeof registry.canUseSlotForInstance === "function") {
    return registry.canUseSlotForInstance(input);
  }
  if (normalizedScope !== null) {
    return registry.hasActiveHost(normalizedScope);
  }
  return registry.hasActiveHost();
}

export function getReasoningBodySlotRegistry(): ReasoningBodySlotRegistry {
  const hostGlobal = globalThis as Record<PropertyKey, unknown>;
  const existing = hostGlobal[REASONING_BODY_SLOT_SYMBOL];
  if (isValidRegistry(existing)) {
    return existing;
  }
  const created = createReasoningBodySlotRegistry();
  hostGlobal[REASONING_BODY_SLOT_SYMBOL] = created;
  return created;
}
