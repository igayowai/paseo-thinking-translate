import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DEFAULT_TRANSLATION_SETTINGS } from "../../shared/settings.ts";
import {
  createContributionSyncController,
  type DynamicContributionSettings,
} from "../contribution-sync.ts";
import {
  allocateSlotInstanceId,
  canUseSlotForInstance,
  getReasoningBodySlotRegistry,
  REASONING_BODY_SLOT_SYMBOL,
  SLOT_INSTANCES_SYMBOL,
  trackLocalSlotInstance,
  type ReasoningBodySlotProvider,
  type ReasoningBodySlotRegistry,
} from "../reasoning-slot.ts";
import {
  getSettingsStoreSnapshot,
  subscribeSettingsStore,
  syncSettingsSnapshot,
} from "../settings-store.ts";

const DummyComponent = () => null;

function clearGlobalRegistry(): void {
  const hostGlobal = globalThis as Record<PropertyKey, unknown>;
  delete hostGlobal[REASONING_BODY_SLOT_SYMBOL];
  delete hostGlobal[SLOT_INSTANCES_SYMBOL];
}

describe("client/reasoning-slot.ts cross-plugin slot registry", () => {
  beforeEach(() => {
    clearGlobalRegistry();
  });

  afterEach(() => {
    clearGlobalRegistry();
  });

  it("initializes and reuses the singleton v1 registry on globalThis", () => {
    const reg1 = getReasoningBodySlotRegistry();
    const reg2 = getReasoningBodySlotRegistry();
    assert.equal(reg1, reg2);
    assert.equal(reg1.version, 1);
    assert.equal(reg1.hasActiveHost(), false);
    assert.equal(reg1.getActiveProvider(), null);
  });

  it("supports order-independent host and provider registration", () => {
    const reg = getReasoningBodySlotRegistry();

    // Provider registered before host
    const removeProvider = reg.registerProvider({
      id: "paseo-thinking-translate",
      priority: 10,
      Component: DummyComponent,
    });
    assert.equal(reg.hasActiveHost(), false);
    assert.equal(reg.getActiveProvider()?.id, "paseo-thinking-translate");

    // Host registers afterwards
    const removeHost = reg.registerHost("vivid-activity");
    assert.equal(reg.hasActiveHost(), true);
    assert.equal(reg.getActiveProvider()?.id, "paseo-thinking-translate");

    removeHost();
    assert.equal(reg.hasActiveHost(), false);
    assert.equal(reg.getActiveProvider()?.id, "paseo-thinking-translate");

    removeProvider();
    assert.equal(reg.getActiveProvider(), null);
  });

  it("reference-counts registerHost per hostId and makes cleanup idempotent", () => {
    const reg = getReasoningBodySlotRegistry();
    let notifications = 0;
    const unsubscribe = reg.subscribe(() => {
      notifications += 1;
    });

    const releaseA1 = reg.registerHost("vivid-activity");
    assert.equal(reg.hasActiveHost(), true);
    assert.equal(notifications, 1);

    const releaseA2 = reg.registerHost("vivid-activity");
    assert.equal(reg.hasActiveHost(), true);
    assert.equal(notifications, 1);

    // Calling releaseA1 twice must only decrement once, leaving A2 active
    releaseA1();
    releaseA1();
    assert.equal(reg.hasActiveHost(), true);
    assert.equal(notifications, 1);

    // Second host still keeps active
    const releaseB = reg.registerHost("another-host");
    releaseA2();
    assert.equal(reg.hasActiveHost(), true);
    assert.equal(notifications, 1);

    releaseB();
    assert.equal(reg.hasActiveHost(), false);
    assert.equal(notifications, 2);

    unsubscribe();
  });

  it("protects newer reloaded providers when stale cleanup runs", () => {
    const reg = getReasoningBodySlotRegistry();

    const firstProvider: ReasoningBodySlotProvider = {
      id: "paseo-thinking-translate",
      priority: 10,
      Component: DummyComponent,
    };
    const secondProvider: ReasoningBodySlotProvider = {
      id: "paseo-thinking-translate",
      priority: 10,
      Component: () => null,
    };

    const removeFirst = reg.registerProvider(firstProvider);
    const removeSecond = reg.registerProvider(secondProvider);
    assert.equal(reg.getActiveProvider(), secondProvider);

    // Stale cleanup from old bundle must NOT remove the newer reloaded provider
    removeFirst();
    assert.equal(reg.getActiveProvider(), secondProvider);

    // Cleanup of the active provider removes it cleanly
    removeSecond();
    assert.equal(reg.getActiveProvider(), null);
  });

  it("selects highest priority provider with ascending id tie-breaker", () => {
    const reg = getReasoningBodySlotRegistry();

    const removeLow = reg.registerProvider({
      id: "alpha-low",
      priority: 5,
      Component: DummyComponent,
    });
    const removeDefault = reg.registerProvider({
      id: "aaa-default",
      Component: DummyComponent,
    });
    const removeHighB = reg.registerProvider({
      id: "z-high",
      priority: 20,
      Component: DummyComponent,
    });
    const removeHighA = reg.registerProvider({
      id: "a-high",
      priority: 20,
      Component: DummyComponent,
    });

    assert.equal(reg.getActiveProvider()?.id, "a-high");

    removeHighA();
    assert.equal(reg.getActiveProvider()?.id, "z-high");

    removeHighB();
    assert.equal(reg.getActiveProvider()?.id, "alpha-low");

    removeLow();
    assert.equal(reg.getActiveProvider()?.id, "aaa-default");

    removeDefault();
    assert.equal(reg.getActiveProvider(), null);
  });

  it("notifies subscribers on changes and stops notifying after unsubscribe", () => {
    const reg = getReasoningBodySlotRegistry();
    const events: string[] = [];

    const unsubscribe = reg.subscribe(() => {
      events.push(`${reg.hasActiveHost() ? "host" : "nohost"}:${reg.getActiveProvider()?.id ?? "none"}`);
    });

    const removeHost = reg.registerHost("vivid-activity");
    const removeProvider = reg.registerProvider({
      id: "paseo-thinking-translate",
      priority: 10,
      Component: DummyComponent,
    });

    unsubscribe();

    removeProvider();
    removeHost();

    assert.deepEqual(events, [
      "host:none",
      "host:paseo-thinking-translate",
    ]);
  });

  it("isolates multiple installations by unique token and safely falls back on unscoped multi-host v1", () => {
    const reg = getReasoningBodySlotRegistry();
    const releaseVivid = reg.registerHost("vivid-activity");

    const providerA: ReasoningBodySlotProvider = {
      id: "paseo-thinking-translate",
      priority: 10,
      instanceId: "inst-host-a",
      Component: DummyComponent,
    };
    const providerB: ReasoningBodySlotProvider = {
      id: "paseo-thinking-translate",
      priority: 10,
      instanceId: "inst-host-b",
      Component: () => null,
    };

    // Single unscoped instance -> normal v1 slot usage
    const removeA = reg.registerProvider(providerA);
    assert.equal(reg.hasActiveHost(), true);
    assert.equal(
      canUseSlotForInstance(reg, {
        providerId: "paseo-thinking-translate",
        instanceId: "inst-host-a",
      }),
      true,
    );
    assert.equal(reg.getActiveProvider(), providerA);

    // Second unscoped instance connects -> multi-host safety fallback engages
    const removeB = reg.registerProvider(providerB);
    assert.equal(reg.hasActiveHost(), false);
    assert.equal(
      canUseSlotForInstance(reg, {
        providerId: "paseo-thinking-translate",
        instanceId: "inst-host-a",
      }),
      false,
    );
    assert.equal(
      canUseSlotForInstance(reg, {
        providerId: "paseo-thinking-translate",
        instanceId: "inst-host-b",
      }),
      false,
    );
    assert.equal(reg.getActiveProvider(), null);

    // Unmounting Host B deletes ONLY B; Host A stays intact and resumes Vivid v1 slot
    removeB();
    assert.equal(reg.hasActiveHost(), true);
    assert.equal(
      canUseSlotForInstance(reg, {
        providerId: "paseo-thinking-translate",
        instanceId: "inst-host-a",
      }),
      true,
    );
    assert.equal(reg.getActiveProvider(), providerA);

    removeA();
    assert.equal(reg.getActiveProvider(), null);
    releaseVivid();
  });

  it("supports hostId-scoped multi-host slot isolation simultaneously", () => {
    const reg = getReasoningBodySlotRegistry();
    const releaseHostA = reg.registerHost("vivid-activity", "host-a");
    const releaseHostB = reg.registerHost("vivid-activity", "host-b");

    const providerA: ReasoningBodySlotProvider = {
      id: "paseo-thinking-translate",
      priority: 10,
      hostId: "host-a",
      instanceId: "inst-a",
      Component: DummyComponent,
    };
    const providerB: ReasoningBodySlotProvider = {
      id: "paseo-thinking-translate",
      priority: 10,
      hostId: "host-b",
      instanceId: "inst-b",
      Component: () => null,
    };

    const removeA = reg.registerProvider(providerA);
    const removeB = reg.registerProvider(providerB);

    assert.equal(reg.hasActiveHost("host-a"), true);
    assert.equal(reg.hasActiveHost("host-b"), true);
    assert.equal(reg.hasActiveHost("host-c"), false);
    assert.equal(
      canUseSlotForInstance(reg, {
        providerId: "paseo-thinking-translate",
        hostId: "host-a",
        instanceId: "inst-a",
      }),
      true,
    );
    assert.equal(reg.getActiveProvider("host-a"), providerA);
    assert.equal(reg.getActiveProvider("host-b"), providerB);

    // Removing Host B does not disrupt Host A
    removeB();
    releaseHostB();
    assert.equal(reg.hasActiveHost("host-b"), false);
    assert.equal(reg.getActiveProvider("host-b"), null);
    assert.equal(reg.hasActiveHost("host-a"), true);
    assert.equal(reg.getActiveProvider("host-a"), providerA);

    removeA();
    releaseHostA();
  });
});

describe("client/contribution-sync.ts reentrancy & lifecycle", () => {
  beforeEach(() => {
    clearGlobalRegistry();
  });

  afterEach(() => {
    clearGlobalRegistry();
  });

  it("toggles enabled true -> false -> true repeatedly with real slotRegistry without stack overflow", () => {
    const slotRegistry = getReasoningBodySlotRegistry();
    let settings: DynamicContributionSettings = {
      enabled: true,
      respectVividFold: true,
      showComposerToggle: true,
    };

    let providerRegisterCount = 0;
    let providerCleanupCount = 0;
    let transformerActive = false;
    let transformerRegisterCount = 0;
    let transformerCleanupCount = 0;
    let composerActive = false;
    let nudgeCount = 0;

    const controller = createContributionSyncController({
      getValues: () => settings,
      slotRegistry,
      registerSlotProvider: () => {
        providerRegisterCount += 1;
        const remove = slotRegistry.registerProvider({
          id: "paseo-thinking-translate",
          priority: 10,
          Component: DummyComponent,
        });
        return () => {
          providerCleanupCount += 1;
          remove();
        };
      },
      registerTransformer: () => {
        transformerRegisterCount += 1;
        transformerActive = true;
        return () => {
          transformerCleanupCount += 1;
          transformerActive = false;
        };
      },
      registerComposerItem: () => {
        composerActive = true;
        return () => {
          composerActive = false;
        };
      },
      nudge: () => {
        nudgeCount += 1;
      },
    });

    // Initial startup with enabled: true (slotRegistry is already subscribed)
    controller.sync();
    assert.equal(slotRegistry.getActiveProvider()?.id, "paseo-thinking-translate");
    assert.equal(providerRegisterCount, 1);
    assert.equal(providerCleanupCount, 0);
    assert.equal(transformerActive, true);
    assert.equal(controller.hasActiveTransformer(), true);
    assert.equal(transformerRegisterCount, 1);
    assert.equal(composerActive, true);

    // Toggle off -> on -> off -> on -> off -> on (reproduces the original reentrant crash chain)
    for (let cycle = 1; cycle <= 3; cycle += 1) {
      settings = { ...settings, enabled: false };
      controller.sync();
      assert.equal(slotRegistry.getActiveProvider(), null);
      assert.equal(providerRegisterCount, cycle);
      assert.equal(providerCleanupCount, cycle);
      assert.equal(transformerActive, false);
      assert.equal(controller.hasActiveTransformer(), false);
      assert.equal(transformerCleanupCount, cycle);
      assert.equal(composerActive, true);

      settings = { ...settings, enabled: true };
      controller.sync();
      assert.equal(slotRegistry.getActiveProvider()?.id, "paseo-thinking-translate");
      assert.equal(providerRegisterCount, cycle + 1);
      assert.equal(providerCleanupCount, cycle);
      assert.equal(transformerActive, true);
      assert.equal(controller.hasActiveTransformer(), true);
      assert.equal(transformerRegisterCount, cycle + 1);
      assert.equal(composerActive, true);
    }

    // Dispose cleans up all registrations and unsubscribes
    controller.dispose();
    assert.equal(slotRegistry.getActiveProvider(), null);
    assert.equal(providerCleanupCount, 4);
    assert.equal(transformerActive, false);
    assert.equal(controller.hasActiveTransformer(), false);
    assert.equal(transformerCleanupCount, 4);
    assert.equal(composerActive, false);
    assert.equal(nudgeCount, 0);

    // Subsequent sync or host transitions after dispose are no-ops
    const releaseHost = slotRegistry.registerHost("vivid-activity");
    controller.sync();
    releaseHost();
    assert.equal(providerRegisterCount, 4);
    assert.equal(transformerRegisterCount, 4);
  });

  it("converges transformer and slot mutual exclusion when host registers/unregisters synchronously during notification", () => {
    const slotRegistry = getReasoningBodySlotRegistry();
    let settings: DynamicContributionSettings = {
      enabled: false,
      respectVividFold: true,
      showComposerToggle: true,
    };

    let transformerActive = false;
    let transformerRegisterCount = 0;
    const injectedHost: { release: (() => void) | null } = { release: null };
    let injectedHostOnProviderNotify = false;

    const controller = createContributionSyncController({
      getValues: () => settings,
      slotRegistry,
      registerSlotProvider: () =>
        slotRegistry.registerProvider({
          id: "paseo-thinking-translate",
          priority: 10,
          Component: DummyComponent,
        }),
      registerTransformer: () => {
        transformerRegisterCount += 1;
        transformerActive = true;
        return () => {
          transformerActive = false;
        };
      },
      registerComposerItem: () => () => {},
      nudge: () => {},
    });

    // External listener that synchronously registers a host during our provider's notify()
    const unsubscribeExternal = slotRegistry.subscribe(() => {
      if (
        !injectedHostOnProviderNotify &&
        slotRegistry.getActiveProvider()?.id === "paseo-thinking-translate" &&
        !slotRegistry.hasActiveHost()
      ) {
        injectedHostOnProviderNotify = true;
        injectedHost.release = slotRegistry.registerHost("vivid-activity");
      }
    });

    controller.sync();
    assert.equal(slotRegistry.getActiveProvider(), null);
    assert.equal(transformerActive, false);

    // Turning enabled on triggers registerProvider -> notify -> external listener calls registerHost -> reentrant notify!
    settings = { ...settings, enabled: true };
    controller.sync();

    assert.equal(injectedHostOnProviderNotify, true);
    assert.equal(slotRegistry.hasActiveHost(), true);
    assert.equal(slotRegistry.getActiveProvider()?.id, "paseo-thinking-translate");
    assert.equal(transformerActive, false);
    assert.equal(controller.hasActiveTransformer(), false);
    assert.equal(transformerRegisterCount, 0);

    // Host unregisters -> standalone transformer takes over while provider remains registered
    assert.ok(injectedHost.release);
    injectedHost.release();
    injectedHost.release = null;
    assert.equal(slotRegistry.hasActiveHost(), false);
    assert.equal(slotRegistry.getActiveProvider()?.id, "paseo-thinking-translate");
    assert.equal(transformerActive, true);
    assert.equal(controller.hasActiveTransformer(), true);
    assert.equal(transformerRegisterCount, 1);

    // Host re-registers -> standalone transformer yields immediately
    const releaseHostAgain = slotRegistry.registerHost("vivid-activity");
    assert.equal(slotRegistry.hasActiveHost(), true);
    assert.equal(transformerActive, false);
    assert.equal(controller.hasActiveTransformer(), false);

    // Simulate synchronous host registration while registerTransformer is mid-flight
    releaseHostAgain();
    assert.equal(transformerActive, true);
    assert.equal(controller.hasActiveTransformer(), true);
    controller.dispose();
    assert.equal(controller.hasActiveTransformer(), false);
    unsubscribeExternal();
  });

  it("converges via dirty-flag resync loop when host registers mid-flight inside registerTransformer", () => {
    const slotRegistry = getReasoningBodySlotRegistry();
    const settings: DynamicContributionSettings = {
      enabled: true,
      respectVividFold: true,
      showComposerToggle: false,
    };

    let transformerActive = false;
    const hostHandle: { release: (() => void) | null } = { release: null };

    const controller = createContributionSyncController({
      getValues: () => settings,
      slotRegistry,
      registerSlotProvider: () =>
        slotRegistry.registerProvider({
          id: "paseo-thinking-translate",
          priority: 10,
          Component: DummyComponent,
        }),
      registerTransformer: () => {
        transformerActive = true;
        // Host appears synchronously before registerTransformer returns its cleanup handle
        if (!hostHandle.release) {
          hostHandle.release = slotRegistry.registerHost("vivid-activity");
        }
        return () => {
          transformerActive = false;
        };
      },
      registerComposerItem: () => () => {},
      nudge: () => {},
    });

    controller.sync();
    // Resync loop must immediately tear down the just-registered transformer so slot & transformer stay mutually exclusive
    assert.equal(slotRegistry.hasActiveHost(), true);
    assert.equal(slotRegistry.getActiveProvider()?.id, "paseo-thinking-translate");
    assert.equal(transformerActive, false);

    // Unregistering host restores standalone transformer cleanly
    assert.ok(hostHandle.release);
    hostHandle.release();
    assert.equal(slotRegistry.hasActiveHost(), false);
    assert.equal(transformerActive, true);

    controller.dispose();
  });

  it("releases syncing lock in finally if a registration throws so subsequent syncs recover", () => {
    const slotRegistry = getReasoningBodySlotRegistry();
    const settings: DynamicContributionSettings = {
      enabled: true,
      respectVividFold: true,
      showComposerToggle: false,
    };

    let shouldThrow = true;
    let transformerActive = false;

    const controller = createContributionSyncController({
      getValues: () => settings,
      slotRegistry,
      registerSlotProvider: () => {
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error("boom");
        }
        return slotRegistry.registerProvider({
          id: "paseo-thinking-translate",
          priority: 10,
          Component: DummyComponent,
        });
      },
      registerTransformer: () => {
        transformerActive = true;
        return () => {
          transformerActive = false;
        };
      },
      registerComposerItem: () => () => {},
      nudge: () => {},
    });

    assert.throws(() => controller.sync(), /boom/);
    assert.equal(slotRegistry.getActiveProvider(), null);
    assert.equal(transformerActive, false);

    // Next sync must succeed rather than deadlocking on syncing = true
    controller.sync();
    assert.equal(slotRegistry.getActiveProvider()?.id, "paseo-thinking-translate");
    assert.equal(transformerActive, true);
    assert.equal(controller.hasActiveTransformer(), true);

    controller.dispose();
  });

  it("reports hasActiveTransformer() as false while Vivid host is active and true when no host is active", () => {
    const slotRegistry = getReasoningBodySlotRegistry();
    let settings: DynamicContributionSettings = {
      enabled: true,
      respectVividFold: true,
      showComposerToggle: false,
    };

    const controller = createContributionSyncController({
      getValues: () => settings,
      slotRegistry,
      registerSlotProvider: () =>
        slotRegistry.registerProvider({
          id: "paseo-thinking-translate",
          priority: 10,
          Component: DummyComponent,
        }),
      registerTransformer: () => () => {},
      registerComposerItem: () => () => {},
      nudge: () => {},
    });

    // Before first sync
    assert.equal(controller.hasActiveTransformer(), false);

    // No Vivid host active -> standalone transformer is active
    controller.sync();
    assert.equal(controller.hasActiveTransformer(), true);

    // Vivid host activates with respectVividFold = true -> yields standalone transformer
    const releaseHost = slotRegistry.registerHost("vivid-activity");
    assert.equal(controller.hasActiveTransformer(), false);

    // Turning respectVividFold off re-activates standalone transformer even while Vivid host exists
    settings = { ...settings, respectVividFold: false };
    controller.sync();
    assert.equal(controller.hasActiveTransformer(), true);

    // Turning respectVividFold back on yields again while Vivid host is active
    settings = { ...settings, respectVividFold: true };
    controller.sync();
    assert.equal(controller.hasActiveTransformer(), false);

    // Vivid host releases -> standalone transformer becomes active again
    releaseHost();
    assert.equal(controller.hasActiveTransformer(), true);

    controller.dispose();
    assert.equal(controller.hasActiveTransformer(), false);
  });

  it("gates registrations behind isLoaded until real host settings finish loading", () => {
    const slotRegistry = getReasoningBodySlotRegistry();
    let loaded = false;
    let settings: DynamicContributionSettings = {
      enabled: true,
      respectVividFold: true,
      showComposerToggle: true,
    };

    let providerCount = 0;
    let transformerCount = 0;
    let composerCount = 0;

    const controller = createContributionSyncController({
      getValues: () => settings,
      isLoaded: () => loaded,
      slotRegistry,
      registerSlotProvider: () => {
        providerCount += 1;
        return () => {};
      },
      registerTransformer: () => {
        transformerCount += 1;
        return () => {};
      },
      registerComposerItem: () => {
        composerCount += 1;
        return () => {};
      },
      nudge: () => {},
    });

    // Before settings load -> nothing registers even though default values have enabled: true
    controller.sync();
    assert.equal(providerCount, 0);
    assert.equal(transformerCount, 0);
    assert.equal(composerCount, 0);
    assert.equal(controller.hasActiveTransformer(), false);

    // Real settings arrive with enabled: false -> still no transformer/provider
    loaded = true;
    settings = { enabled: false, respectVividFold: true, showComposerToggle: false };
    controller.sync();
    assert.equal(providerCount, 0);
    assert.equal(transformerCount, 0);
    assert.equal(composerCount, 0);

    // Turning enabled: true now registers normally
    settings = { enabled: true, respectVividFold: true, showComposerToggle: true };
    controller.sync();
    assert.equal(providerCount, 1);
    assert.equal(transformerCount, 1);
    assert.equal(composerCount, 1);
    assert.equal(controller.hasActiveTransformer(), true);

    controller.dispose();
  });

  it("unregisters slot providers and falls back to standalone transformers on a legacy v1 registry without canUseSlotForInstance, then recovers when second host unmounts", () => {
    // Simulate an older vivid-activity v1 registry lacking `canUseSlotForInstance`
    // and storing providers in a single Map keyed by `provider.id`.
    const legacyProviders = new Map<string, ReasoningBodySlotProvider>();
    const legacyListeners = new Set<() => void>();
    let legacyHostCount = 0;
    const notifyLegacy = () => {
      for (const listener of [...legacyListeners]) listener();
    };
    const legacyRegistry: ReasoningBodySlotRegistry = {
      version: 1,
      registerHost() {
        legacyHostCount += 1;
        notifyLegacy();
        return () => {
          legacyHostCount = Math.max(0, legacyHostCount - 1);
          notifyLegacy();
        };
      },
      hasActiveHost() {
        return legacyHostCount > 0;
      },
      registerProvider(provider) {
        legacyProviders.set(provider.id, provider);
        notifyLegacy();
        return () => {
          if (legacyProviders.get(provider.id) === provider) {
            legacyProviders.delete(provider.id);
            notifyLegacy();
          }
        };
      },
      getActiveProvider() {
        return legacyProviders.values().next().value ?? null;
      },
      subscribe(listener) {
        legacyListeners.add(listener);
        return () => {
          legacyListeners.delete(listener);
        };
      },
    };
    assert.equal(legacyRegistry.canUseSlotForInstance, undefined);

    const releaseLegacyVivid = legacyRegistry.registerHost("vivid-activity");
    const settings: DynamicContributionSettings = {
      enabled: true,
      respectVividFold: true,
      showComposerToggle: false,
    };

    const instanceA = allocateSlotInstanceId("paseo-thinking-translate");
    const instanceB = allocateSlotInstanceId("paseo-thinking-translate");
    assert.notEqual(instanceA, instanceB);

    const untrackA = trackLocalSlotInstance("paseo-thinking-translate", instanceA);
    const providerA: ReasoningBodySlotProvider = {
      id: "paseo-thinking-translate",
      priority: 10,
      instanceId: instanceA,
      Component: DummyComponent,
    };
    const controllerA = createContributionSyncController({
      getValues: () => settings,
      slotRegistry: legacyRegistry,
      providerId: "paseo-thinking-translate",
      instanceId: instanceA,
      registerSlotProvider: () => legacyRegistry.registerProvider(providerA),
      registerTransformer: () => () => {},
      registerComposerItem: () => () => {},
      nudge: () => {},
    });

    // Host A alone -> registers slot provider on legacy v1 registry and yields standalone transformer
    controllerA.sync();
    assert.equal(legacyRegistry.getActiveProvider(), providerA);
    assert.equal(controllerA.hasActiveTransformer(), false);

    // Host B joins (separate bundle sharing globalThis[SLOT_INSTANCES_SYMBOL])
    const untrackB = trackLocalSlotInstance("paseo-thinking-translate", instanceB);
    const providerB: ReasoningBodySlotProvider = {
      id: "paseo-thinking-translate",
      priority: 10,
      instanceId: instanceB,
      Component: () => null,
    };
    const controllerB = createContributionSyncController({
      getValues: () => settings,
      slotRegistry: legacyRegistry,
      providerId: "paseo-thinking-translate",
      instanceId: instanceB,
      registerSlotProvider: () => legacyRegistry.registerProvider(providerB),
      registerTransformer: () => () => {},
      registerComposerItem: () => () => {},
      nudge: () => {},
    });
    controllerB.sync();

    // Both hosts must unregister from the legacy v1 registry and run isolated standalone transformers
    assert.equal(
      canUseSlotForInstance(legacyRegistry, {
        providerId: "paseo-thinking-translate",
        instanceId: instanceA,
      }),
      false,
    );
    assert.equal(legacyRegistry.getActiveProvider(), null);
    assert.equal(controllerA.hasActiveTransformer(), true);
    assert.equal(controllerB.hasActiveTransformer(), true);

    // Host B unmounts -> Host A automatically re-registers slot provider and yields standalone transformer
    controllerB.dispose();
    untrackB();
    assert.equal(
      canUseSlotForInstance(legacyRegistry, {
        providerId: "paseo-thinking-translate",
        instanceId: instanceA,
      }),
      true,
    );
    assert.equal(legacyRegistry.getActiveProvider(), providerA);
    assert.equal(controllerA.hasActiveTransformer(), false);

    controllerA.dispose();
    untrackA();
    assert.equal(legacyRegistry.getActiveProvider(), null);
    releaseLegacyVivid();
  });
});

describe("client/settings-store.ts syncSettingsSnapshot idempotency", () => {
  it("skips emitting when revision and normalized values are unchanged, and emits on revision or field changes", () => {
    let notifications = 0;
    const unsubscribe = subscribeSettingsStore(() => {
      notifications += 1;
    });

    try {
      const initialRev = `rev-idempotency-${Date.now()}`;
      syncSettingsSnapshot({ ...DEFAULT_TRANSLATION_SETTINGS }, initialRev);
      const firstSnapshot = getSettingsStoreSnapshot();
      assert.equal(notifications, 1);
      assert.equal(firstSnapshot.loaded, true);
      assert.equal(firstSnapshot.saving, false);
      assert.equal(firstSnapshot.revision, initialRev);

      // Same revision + fresh object clone with identical normalized values -> must NOT emit or replace snapshot
      syncSettingsSnapshot(
        {
          ...DEFAULT_TRANSLATION_SETTINGS,
          baseUrl: `  ${DEFAULT_TRANSLATION_SETTINGS.baseUrl}  `,
        },
        initialRev,
      );
      assert.equal(notifications, 1);
      assert.equal(getSettingsStoreSnapshot(), firstSnapshot);

      // Different revision with same values -> must emit
      const secondRev = `${initialRev}-next`;
      syncSettingsSnapshot({ ...DEFAULT_TRANSLATION_SETTINGS }, secondRev);
      assert.equal(notifications, 2);
      assert.equal(getSettingsStoreSnapshot().revision, secondRev);

      // Same revision with any changed field -> must emit
      syncSettingsSnapshot(
        { ...DEFAULT_TRANSLATION_SETTINGS, enabled: !DEFAULT_TRANSLATION_SETTINGS.enabled },
        secondRev,
      );
      assert.equal(notifications, 3);
      assert.equal(
        getSettingsStoreSnapshot().values.enabled,
        !DEFAULT_TRANSLATION_SETTINGS.enabled,
      );

      // Same revision + same changed values again -> must NOT emit
      const thirdSnapshot = getSettingsStoreSnapshot();
      syncSettingsSnapshot(
        { ...DEFAULT_TRANSLATION_SETTINGS, enabled: !DEFAULT_TRANSLATION_SETTINGS.enabled },
        secondRev,
      );
      assert.equal(notifications, 3);
      assert.equal(getSettingsStoreSnapshot(), thirdSnapshot);

      // Different numeric field on same revision -> must emit
      syncSettingsSnapshot(
        {
          ...DEFAULT_TRANSLATION_SETTINGS,
          enabled: !DEFAULT_TRANSLATION_SETTINGS.enabled,
          streamDebounceMs: 1500,
        },
        secondRev,
      );
      assert.equal(notifications, 4);
      assert.equal(getSettingsStoreSnapshot().values.streamDebounceMs, 1500);
    } finally {
      unsubscribe();
    }
  });
});
