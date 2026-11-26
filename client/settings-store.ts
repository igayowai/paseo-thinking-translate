import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import {
  DEFAULT_TRANSLATION_SETTINGS,
  parseTranslationSettings,
  translationSettings,
  type TranslationSettingsValues,
} from "../shared/settings.ts";

export interface SettingsStoreSnapshot {
  readonly values: TranslationSettingsValues;
  readonly revision: string | null;
  readonly loaded: boolean;
  readonly saving: boolean;
}

const rpcContracts = settingsRpc(translationSettings.id);

let boundClient: PluginClientContext | null = null;
let bindGeneration = 0;
let snapshot: SettingsStoreSnapshot = {
  values: DEFAULT_TRANSLATION_SETTINGS,
  revision: null,
  loaded: false,
  saving: false,
};

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function setSnapshot(next: SettingsStoreSnapshot): void {
  snapshot = next;
  emit();
}

export function getSettingsStoreSnapshot(): SettingsStoreSnapshot {
  return snapshot;
}

export function subscribeSettingsStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTranslationSettingsStore(): SettingsStoreSnapshot {
  return useSyncExternalStore(
    subscribeSettingsStore,
    getSettingsStoreSnapshot,
    getSettingsStoreSnapshot,
  );
}

export function getBoundClient(): PluginClientContext | null {
  return boundClient;
}

export function openPluginSettings(screenId = "translation"): void {
  boundClient?.openSettings(screenId);
}

function areTranslationSettingsEqual(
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

export function syncSettingsSnapshot(
  values: TranslationSettingsValues,
  revision: string,
): void {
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

export async function refreshTranslationSettings(): Promise<SettingsStoreSnapshot> {
  const client = boundClient;
  const generation = bindGeneration;
  if (!client) return snapshot;

  try {
    const result = await client.rpc(rpcContracts.read, {});
    if (generation !== bindGeneration) return snapshot;

    if (result.status === "ready") {
      const values = parseTranslationSettings(result.values);
      setSnapshot({
        values,
        revision: result.revision,
        loaded: true,
        saving: false,
      });
    } else {
      setSnapshot({
        values: DEFAULT_TRANSLATION_SETTINGS,
        revision: result.revision,
        loaded: true,
        saving: false,
      });
    }
  } catch (error) {
    if (generation === bindGeneration) {
      console.warn("[paseo-thinking-translate] Failed to read settings", error);
    }
  }
  return snapshot;
}

type BoolResult = boolean;
type AsyncBool = Promise<BoolResult>;
type VoidResult = void;
type AsyncVoid = Promise<VoidResult>;

export async function patchTranslationSettings(
  patch: Partial<TranslationSettingsValues>,
): AsyncBool {
  const client = boundClient;
  const generation = bindGeneration;
  if (!client) return false;

  setSnapshot({ ...snapshot, saving: true });

  const tryWrite = async (): Promise<"saved" | "conflict" | "failed"> => {
    let revision = snapshot.revision;
    if (revision === null) {
      await refreshTranslationSettings();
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
      await refreshTranslationSettings();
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

/**
 * Binds the shared settings store to the Paseo plugin client lifecycle,
 * loads current settings, and observes cross-surface settings changes.
 */
export function bindSettingsStore(client: PluginClientContext): () => void {
  bindGeneration += 1;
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

  return () => {
    abortController.abort();
    if (releaseObservation) {
      void Promise.resolve(releaseObservation()).catch(() => {});
      releaseObservation = null;
    }
    if (generation === bindGeneration) {
      boundClient = null;
      bindGeneration += 1;
    }
  };
}
