import type { PluginClientContext } from "@getpaseo/plugin/client";
import { createContext, useContext, type ReactNode } from "react";
import type { VividCompatStatus } from "../shared/contracts.ts";
import { allocateSlotInstanceId } from "./reasoning-slot.ts";
import {
  createSettingsStore,
  defaultSettingsStore,
  useTranslationSettingsStore,
  useTranslationSettingsValues,
  type SettingsStore,
  type SettingsStoreSnapshot,
  type SettingsStoreValuesSnapshot,
} from "./settings-store.ts";
import {
  createVividCompatStore,
  defaultVividCompatStore,
  useIsLatestReasoning,
  useObserveAgentVividFold,
  useVividCompatStatus,
  type VividCompatStore,
} from "./vivid-compat.ts";

export interface ClientRuntime {
  readonly instanceId: string;
  readonly hostId?: string;
  readonly client: PluginClientContext | null;
  readonly settingsStore: SettingsStore;
  readonly vividCompat: VividCompatStore;
  readonly dispose: () => void;
}

export function createClientRuntime(
  client: PluginClientContext,
  options?: {
    readonly hostId?: string;
    readonly onFoldKeysChanged?: () => void;
  },
): ClientRuntime {
  const instanceId = allocateSlotInstanceId("paseo-thinking-translate");
  const settingsStore = createSettingsStore(client);
  const vividCompat = createVividCompatStore(client, options?.onFoldKeysChanged);

  return {
    instanceId,
    hostId: options?.hostId,
    client,
    settingsStore,
    vividCompat,
    dispose() {
      vividCompat.dispose();
      settingsStore.dispose();
    },
  };
}

const defaultClientRuntime: ClientRuntime = {
  instanceId: "paseo-thinking-translate:default",
  client: null,
  settingsStore: defaultSettingsStore,
  vividCompat: defaultVividCompatStore,
  dispose() {},
};

const ClientRuntimeContext = createContext<ClientRuntime>(defaultClientRuntime);

export function ClientRuntimeProvider({
  runtime,
  children,
}: {
  readonly runtime: ClientRuntime;
  readonly children: ReactNode;
}) {
  return (
    <ClientRuntimeContext.Provider value={runtime}>{children}</ClientRuntimeContext.Provider>
  );
}

export function useClientRuntime(): ClientRuntime {
  return useContext(ClientRuntimeContext);
}

export function useRuntimeSettingsStore(): SettingsStoreSnapshot {
  const runtime = useClientRuntime();
  return useTranslationSettingsStore(runtime.settingsStore);
}

export function useRuntimeSettingsValues(): SettingsStoreValuesSnapshot {
  const runtime = useClientRuntime();
  return useTranslationSettingsValues(runtime.settingsStore);
}

export function useRuntimeVividCompatStatus(): VividCompatStatus {
  const runtime = useClientRuntime();
  return useVividCompatStatus(runtime.vividCompat);
}

export function useRuntimeObserveAgentVividFold(
  agentId: string,
  phase: "streaming" | "complete",
  respectVividFold: boolean,
  agentRunning?: boolean,
): void {
  const runtime = useClientRuntime();
  useObserveAgentVividFold(agentId, phase, respectVividFold, agentRunning, runtime.vividCompat);
}

export function useRuntimeIsLatestReasoning(
  agentId: string,
  timestamp: Date,
  isStreaming: boolean,
  text: string,
  agentLastActivityMs?: number | null,
): boolean {
  const runtime = useClientRuntime();
  return useIsLatestReasoning(
    agentId,
    timestamp,
    isStreaming,
    text,
    agentLastActivityMs,
    runtime.vividCompat,
  );
}
