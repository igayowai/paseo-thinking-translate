import type { PluginTheme } from "@getpaseo/plugin";
import type { ComponentType, ReactNode } from "react";

export const REASONING_BODY_SLOT_SYMBOL = Symbol.for(
  "paseo.vividActivity.reasoningBodySlot.v1",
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
  readonly Component: ComponentType<ReasoningBodySlotProps>;
}

export interface ReasoningBodySlotRegistry {
  readonly version: 1;
  registerHost(hostId: string): () => void;
  hasActiveHost(): boolean;
  registerProvider(provider: ReasoningBodySlotProvider): () => void;
  getActiveProvider(): ReasoningBodySlotProvider | null;
  subscribe(listener: () => void): () => void;
}

type KeyString = string;
type SlotListener = () => void;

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

function createReasoningBodySlotRegistry(): ReasoningBodySlotRegistry {
  const hostCounts = new Map<KeyString, number>();
  const providers = new Map<KeyString, ReasoningBodySlotProvider>();
  const listeners = new Set<SlotListener>();

  const notify = () => {
    for (const listener of [...listeners]) {
      listener();
    }
  };

  const hasActiveHost = (): boolean => hostCounts.size > 0;

  return {
    version: 1,

    registerHost(hostId: string): () => void {
      const hadActive = hasActiveHost();
      const prev = hostCounts.get(hostId) ?? 0;
      hostCounts.set(hostId, prev + 1);
      let released = false;

      if (!hadActive && hasActiveHost()) {
        notify();
      }

      return () => {
        if (released) return;
        released = true;
        const current = hostCounts.get(hostId);
        if (current === undefined) return;
        const wasActive = hasActiveHost();
        if (current <= 1) {
          hostCounts.delete(hostId);
        } else {
          hostCounts.set(hostId, current - 1);
        }
        if (wasActive !== hasActiveHost()) {
          notify();
        }
      };
    },

    hasActiveHost,

    registerProvider(provider: ReasoningBodySlotProvider): () => void {
      providers.set(provider.id, provider);
      let released = false;
      notify();

      return () => {
        if (released) return;
        released = true;
        // Guard against hot-reload race: only delete if the exact registered reference matches.
        if (providers.get(provider.id) === provider) {
          providers.delete(provider.id);
          notify();
        }
      };
    },

    getActiveProvider(): ReasoningBodySlotProvider | null {
      if (providers.size === 0) return null;
      let winner: ReasoningBodySlotProvider | null = null;
      for (const candidate of providers.values()) {
        if (!winner) {
          winner = candidate;
          continue;
        }
        const candidatePriority = candidate.priority ?? 0;
        const winnerPriority = winner.priority ?? 0;
        if (
          candidatePriority > winnerPriority ||
          (candidatePriority === winnerPriority && candidate.id < winner.id)
        ) {
          winner = candidate;
        }
      }
      return winner;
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
