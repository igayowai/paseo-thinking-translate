import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useCallback, useSyncExternalStore } from "react";
import {
  DEFAULT_TRANSLATION_SETTINGS,
  parseTranslationSettings,
  translationSettings,
  type DisplayMode,
  type TranslationSettingsValues,
} from "../shared/settings.ts";
import { ClientTranslationCache } from "./translation-plan.ts";

export interface SettingsStoreSnapshot {
  readonly values: TranslationSettingsValues;
  readonly revision: string | null;
  readonly loaded: boolean;
  readonly saving: boolean;
}

export interface SettingsStoreValuesSnapshot {
  readonly values: TranslationSettingsValues;
  readonly loaded: boolean;
}

export interface CardUiOverride {
  readonly collapsed?: boolean;
  readonly displayMode?: DisplayMode;
}

export class CardOverrideCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CardUiOverride>();

  constructor(maxEntries = 200) {
    this.maxEntries = Math.max(16, maxEntries);
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): CardUiOverride | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: string, patch: CardUiOverride): CardUiOverride {
    const existing = this.entries.get(key);
    const merged: CardUiOverride = {
      ...existing,
      ...patch,
    };
    this.entries.delete(key);
    this.entries.set(key, merged);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return merged;
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface SettingsStore {
  readonly clientSegmentCache: ClientTranslationCache;
  readonly cardOverrideCache: CardOverrideCache;
  getSnapshot(): SettingsStoreSnapshot;
  getValuesSnapshot(): SettingsStoreValuesSnapshot;
  subscribe(listener: () => void): () => void;
  subscribeValues(listener: () => void): () => void;
  getBoundClient(): PluginClientContext | null;
  openPluginSettings(screenId?: string): void;
  syncSettingsSnapshot(values: TranslationSettingsValues, revision: string): void;
  refreshTranslationSettings(): Promise<SettingsStoreSnapshot>;
  patchTranslationSettings(patch: Partial<TranslationSettingsValues>): Promise<boolean>;
  bind(client: PluginClientContext): () => void;
  dispose(): void;
}

const rpcContracts = settingsRpc(translationSettings.id);

type BoolResult = boolean;
type AsyncBool = Promise<BoolResult>;
type VoidResult = void;
type AsyncVoid = Promise<VoidResult>;

export function areTranslationSettingsEqual(
  left: TranslationSettingsValues,
  right: TranslationSettingsValues,
): boolean {
  if (left === right) return true;
  const leftKeys = Object.keys(left) as (keyof TranslationSettingsValues)[];
  const rightKeys = Object.keys(right) as (keyof TranslationSettingsValues)[];
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.is(left[key], right[key])) {
      return false;
    }
  }
  return true;
}

export function createSettingsStore(initialClient?: PluginClientContext): SettingsStore {
  let boundClient: PluginClientContext | null = null;
  let bindGeneration = 0;
  let refreshSeq = 0;
  let activeUnbind: (() => void) | null = null;

  let snapshot: SettingsStoreSnapshot = {
    values: DEFAULT_TRANSLATION_SETTINGS,
    revision: null,
    loaded: false,
    saving: false,
  };

  let valuesSnapshot: SettingsStoreValuesSnapshot = {
    values: DEFAULT_TRANSLATION_SETTINGS,
    loaded: false,
  };

  const listeners = new Set<() => void>();
  const valuesListeners = new Set<() => void>();
  const clientSegmentCache = new ClientTranslationCache(1000);
  const cardOverrideCache = new CardOverrideCache(200);

  function emitSet(targets: Set<() => void>): void {
    for (const listener of [...targets]) {
      listener();
    }
  }

  function setSnapshot(next: SettingsStoreSnapshot): void {
    const valuesChanged =
      valuesSnapshot.loaded !== next.loaded ||
      !areTranslationSettingsEqual(valuesSnapshot.values, next.values);

    snapshot = next;
    if (valuesChanged) {
      valuesSnapshot = {
        values: next.values,
        loaded: next.loaded,
      };
    }

    emitSet(listeners);
    if (valuesChanged) {
      emitSet(valuesListeners);
    }
  }

  function getSnapshot(): SettingsStoreSnapshot {
    return snapshot;
  }

  function getValuesSnapshot(): SettingsStoreValuesSnapshot {
    return valuesSnapshot;
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function subscribeValues(listener: () => void): () => void {
    valuesListeners.add(listener);
    return () => {
      valuesListeners.delete(listener);
    };
  }

  function getBoundClient(): PluginClientContext | null {
    return boundClient;
  }

  function openPluginSettings(screenId = "translation"): void {
    boundClient?.openSettings(screenId);
  }

  function syncSettingsSnapshot(values: TranslationSettingsValues, revision: string): void {
    refreshSeq += 1;
    const normalized = parseTranslationSettings(values);
    if (
      snapshot.loaded &&
      !snapshot.saving &&
      snapshot.revision === revision &&
      areTranslationSettingsEqual(snapshot.values, normalized)
    ) {
      return;
    }
    setSnapshot({
      values: normalized,
      revision,
      loaded: true,
      saving: false,
    });
  }

  async function refreshInternal(options?: { readonly keepSaving?: boolean }): Promise<SettingsStoreSnapshot> {
    const client = boundClient;
    const generation = bindGeneration;
    if (!client) return snapshot;

    refreshSeq += 1;
    const seq = refreshSeq;

    try {
      const result = await client.rpc(rpcContracts.read, {});
      if (generation !== bindGeneration || seq !== refreshSeq) {
        return snapshot;
      }

      const nextValues =
        result.status === "ready"
          ? parseTranslationSettings(result.values)
          : DEFAULT_TRANSLATION_SETTINGS;
      const nextRevision = result.revision;
      const nextSaving = options?.keepSaving ? snapshot.saving : false;

      if (
        snapshot.loaded &&
        snapshot.saving === nextSaving &&
        snapshot.revision === nextRevision &&
        areTranslationSettingsEqual(snapshot.values, nextValues)
      ) {
        return snapshot;
      }

      setSnapshot({
        values: nextValues,
        revision: nextRevision,
        loaded: true,
        saving: nextSaving,
      });
    } catch (error) {
      if (generation === bindGeneration && seq === refreshSeq) {
        console.warn("[paseo-thinking-translate] Failed to read settings", error);
      }
    }
    return snapshot;
  }

  function refreshTranslationSettings(): Promise<SettingsStoreSnapshot> {
    return refreshInternal();
  }

  async function patchTranslationSettings(
    patch: Partial<TranslationSettingsValues>,
  ): AsyncBool {
    const client = boundClient;
    const generation = bindGeneration;
    if (!client) return false;

    setSnapshot({ ...snapshot, saving: true });

    const tryWrite = async (): Promise<"saved" | "conflict" | "failed"> => {
      let revision = snapshot.revision;
      if (revision === null) {
        await refreshInternal({ keepSaving: true });
        revision = snapshot.revision;
      }
      if (revision === null || generation !== bindGeneration) {
        return "failed";
      }

      const nextValues = parseTranslationSettings({
        ...snapshot.values,
        ...patch,
      });

      const result = await client.rpc(rpcContracts.write, {
        revision,
        values: nextValues,
      });
      if (generation !== bindGeneration) return "failed";

      if (result.status === "saved") {
        refreshSeq += 1;
        setSnapshot({
          values: parseTranslationSettings(result.values),
          revision: result.revision,
          loaded: true,
          saving: false,
        });
        return "saved";
      }
      if (result.status === "conflict") {
        return "conflict";
      }
      return "failed";
    };

    try {
      const first = await tryWrite();
      if (first === "saved") return true;
      if (first === "conflict") {
        await refreshInternal({ keepSaving: true });
        const second = await tryWrite();
        if (second === "saved") return true;
      }
    } catch (error) {
      console.warn("[paseo-thinking-translate] Failed to update settings", error);
    }

    if (generation === bindGeneration) {
      setSnapshot({ ...snapshot, saving: false });
    }
    return false;
  }

  function bind(client: PluginClientContext): () => void {
    if (activeUnbind) {
      const prevUnbind = activeUnbind;
      activeUnbind = null;
      prevUnbind();
    }

    bindGeneration += 1;
    refreshSeq += 1;
    const generation = bindGeneration;
    boundClient = client;

    const abortController = new AbortController();
    let releaseObservation: (() => VoidResult | AsyncVoid) | null = null;

    void refreshTranslationSettings();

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
              void refreshTranslationSettings();
            }
          },
          update: (message) => {
            if (generation !== bindGeneration) return;
            if (message.type !== "status") return;
            if (message.payload.status !== "plugin_settings_changed") return;
            const settingsId = message.payload.settingsId;
            if (typeof settingsId === "string" && settingsId !== translationSettings.id) {
              return;
            }
            void refreshTranslationSettings();
          },
        });
        releaseObservation = () => observation.release();
      }
    } catch (error) {
      console.warn(
        "[paseo-thinking-translate] Could not observe plugin settings events; falling back to local sync",
        error,
      );
    }

    const unbind = () => {
      abortController.abort();
      if (releaseObservation) {
        void Promise.resolve(releaseObservation()).catch(() => {});
        releaseObservation = null;
      }
      if (generation === bindGeneration) {
        boundClient = null;
        bindGeneration += 1;
        refreshSeq += 1;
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
    }
    clientSegmentCache.clear();
    cardOverrideCache.clear();
  }

  if (initialClient) {
    bind(initialClient);
  }

  return {
    clientSegmentCache,
    cardOverrideCache,
    getSnapshot,
    getValuesSnapshot,
    subscribe,
    subscribeValues,
    getBoundClient,
    openPluginSettings,
    syncSettingsSnapshot,
    refreshTranslationSettings,
    patchTranslationSettings,
    bind,
    dispose,
  };
}

export const defaultSettingsStore: SettingsStore = createSettingsStore();

export function getSettingsStoreSnapshot(): SettingsStoreSnapshot {
  return defaultSettingsStore.getSnapshot();
}

export function getSettingsValuesSnapshot(): SettingsStoreValuesSnapshot {
  return defaultSettingsStore.getValuesSnapshot();
}

export function subscribeSettingsStore(listener: () => void): () => void {
  return defaultSettingsStore.subscribe(listener);
}

export function subscribeSettingsValues(listener: () => void): () => void {
  return defaultSettingsStore.subscribeValues(listener);
}

export function useTranslationSettingsStore(
  store: SettingsStore = defaultSettingsStore,
): SettingsStoreSnapshot {
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  const getSnapshot = useCallback(() => store.getSnapshot(), [store]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useTranslationSettingsValues(
  store: SettingsStore = defaultSettingsStore,
): SettingsStoreValuesSnapshot {
  const subscribe = useCallback((listener: () => void) => store.subscribeValues(listener), [store]);
  const getSnapshot = useCallback(() => store.getValuesSnapshot(), [store]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function getBoundClient(): PluginClientContext | null {
  return defaultSettingsStore.getBoundClient();
}

export function openPluginSettings(screenId = "translation"): void {
  defaultSettingsStore.openPluginSettings(screenId);
}

export function syncSettingsSnapshot(
  values: TranslationSettingsValues,
  revision: string,
): void {
  defaultSettingsStore.syncSettingsSnapshot(values, revision);
}

export function refreshTranslationSettings(): Promise<SettingsStoreSnapshot> {
  return defaultSettingsStore.refreshTranslationSettings();
}

export function patchTranslationSettings(
  patch: Partial<TranslationSettingsValues>,
): AsyncBool {
  return defaultSettingsStore.patchTranslationSettings(patch);
}

/**
 * Binds the default shared settings store to the Paseo plugin client lifecycle,
 * loads current settings, and observes cross-surface settings changes.
 */
export function bindSettingsStore(client: PluginClientContext): () => void {
  return defaultSettingsStore.bind(client);
}
