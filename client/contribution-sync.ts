import type { PluginCleanup } from "@getpaseo/plugin";
import type { ReasoningBodySlotRegistry } from "./reasoning-slot.ts";

export interface DynamicContributionSettings {
  readonly enabled: boolean;
  readonly respectVividFold: boolean;
  readonly showComposerToggle: boolean;
}

export interface ContributionSyncOptions {
  readonly getValues: () => DynamicContributionSettings;
  readonly slotRegistry: Pick<ReasoningBodySlotRegistry, "hasActiveHost" | "subscribe">;
  readonly registerSlotProvider: () => PluginCleanup;
  readonly registerTransformer: () => PluginCleanup;
  readonly registerComposerItem: () => PluginCleanup;
  readonly nudge: () => void;
}

export interface ContributionSyncController {
  readonly sync: () => void;
  readonly dispose: () => void;
  readonly hasActiveTransformer: () => boolean;
}

/**
 * Coordinates dynamic plugin contributions (slot provider, standalone timeline
 * transformer, and composer toggle) with dual reentrancy protection:
 * 1. Reentrancy guard + dirty-flag convergence loop (`syncing` / `resyncNeeded`).
 * 2. Filtered `slotRegistry` subscription that only re-syncs when `hasActiveHost()`
 *    actually changes, ignoring self-triggered provider register/unregister notices.
 */
export function createContributionSyncController(
  options: ContributionSyncOptions,
): ContributionSyncController {
  const {
    getValues,
    slotRegistry,
    registerSlotProvider,
    registerTransformer,
    registerComposerItem,
    nudge,
  } = options;

  let disposed = false;
  let syncing = false;
  let resyncNeeded = false;

  let removeSlotProvider: PluginCleanup | null = null;
  let removeTransformer: PluginCleanup | null = null;
  let removeComposerItem: PluginCleanup | null = null;
  let prevRespectVividFold = getValues().respectVividFold;

  const cleanupRegistrations = () => {
    if (removeSlotProvider) {
      const remover = removeSlotProvider;
      removeSlotProvider = null;
      void remover();
    }
    if (removeTransformer) {
      const remover = removeTransformer;
      removeTransformer = null;
      void remover();
    }
    if (removeComposerItem) {
      const remover = removeComposerItem;
      removeComposerItem = null;
      void remover();
    }
  };

  const sync = () => {
    if (disposed) return;
    if (syncing) {
      resyncNeeded = true;
      return;
    }

    syncing = true;
    try {
      do {
        resyncNeeded = false;
        const values = getValues();

        if (values.enabled && !removeSlotProvider) {
          removeSlotProvider = registerSlotProvider();
        } else if (!values.enabled && removeSlotProvider) {
          const remover = removeSlotProvider;
          removeSlotProvider = null;
          void remover();
        }
        if (disposed) break;

        const vividSlotActive = values.respectVividFold && slotRegistry.hasActiveHost();
        const shouldRegisterTransformer = values.enabled && !vividSlotActive;

        if (shouldRegisterTransformer && !removeTransformer) {
          removeTransformer = registerTransformer();
        } else if (!shouldRegisterTransformer && removeTransformer) {
          const remover = removeTransformer;
          removeTransformer = null;
          void remover();
        } else if (shouldRegisterTransformer && values.respectVividFold !== prevRespectVividFold) {
          nudge();
        }
        prevRespectVividFold = values.respectVividFold;
        if (disposed) break;

        if (values.showComposerToggle && !removeComposerItem) {
          removeComposerItem = registerComposerItem();
        } else if (!values.showComposerToggle && removeComposerItem) {
          const remover = removeComposerItem;
          removeComposerItem = null;
          void remover();
        }
      } while (resyncNeeded && !disposed);
    } finally {
      syncing = false;
      resyncNeeded = false;
      if (disposed) {
        cleanupRegistrations();
      }
    }
  };

  let lastHostActive = slotRegistry.hasActiveHost();
  const unsubscribeSlot = slotRegistry.subscribe(() => {
    const hostActive = slotRegistry.hasActiveHost();
    if (hostActive === lastHostActive) {
      return;
    }
    lastHostActive = hostActive;
    sync();
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unsubscribeSlot();
    cleanupRegistrations();
  };

  const hasActiveTransformer = (): boolean => removeTransformer !== null;

  return {
    sync,
    dispose,
    hasActiveTransformer,
  };
}
