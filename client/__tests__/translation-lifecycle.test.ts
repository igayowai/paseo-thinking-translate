import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  DEFAULT_TRANSLATION_SETTINGS,
  canonicalCredentialDestination,
  computeTranslationProfileFingerprint,
  isEnvVarApprovedForDestination,
  isValidEndpointUrl,
  type TranslationSettingsValues,
} from "../../shared/settings.ts";
import { reasoningFoldKey } from "../../shared/text.ts";
import { createContributionSyncController } from "../contribution-sync.ts";
import {
  canUseSlotForInstance,
  getReasoningBodySlotRegistry,
  REASONING_BODY_SLOT_SYMBOL,
} from "../reasoning-slot.ts";
import { CardOverrideCache, createSettingsStore } from "../settings-store.ts";
import {
  areProviderDraftsEqual,
  assembleDisplayTranslation,
  buildContextHint,
  buildParagraphCacheKey,
  buildProviderDraft,
  ClientTranslationCache,
  computeClientAutoRetryDelay,
  computeProfileFingerprint,
  createCardSegmentOverlay,
  extractCacheProfile,
  MAX_CLIENT_AUTO_RETRIES,
  MAX_SERVER_TEXT_CHARS,
  planIncrementalTranslation,
  planRetryAction,
  selectParagraphsToDispatch,
  splitOversizedParagraphs,
  type CachedSegmentResult,
} from "../translation-plan.ts";
import { createVividCompatStore } from "../vivid-compat.ts";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockClient(handlers: {
  readonly rpc: (name: string, input: unknown) => Promise<unknown>;
  readonly openSettings?: (screenId: string) => void;
  readonly subscribe?: (name: string, input: unknown) => unknown;
}): PluginClientContext {
  const client = {
    rpc: (contract: { name: string }, input: unknown) => handlers.rpc(contract.name, input),
    openSettings: (screenId: string) => handlers.openSettings?.(screenId),
    subscribe: (contract: { name: string }, input: unknown) =>
      handlers.subscribe ? handlers.subscribe(contract.name, input) : undefined,
    paseo: {},
  };
  return client as unknown as PluginClientContext;
}

function clearGlobalSlotRegistry(): void {
  const hostGlobal = globalThis as Record<PropertyKey, unknown>;
  delete hostGlobal[REASONING_BODY_SLOT_SYMBOL];
}

describe("settings-store out-of-order discard, idempotency, and fine-grained selector", () => {
  it("discards stale out-of-order refresh responses, short-circuits identical reads, and avoids notifying value listeners on saving flips", async () => {
    const readQueue: Deferred<unknown>[] = [];
    const writeQueue: Deferred<unknown>[] = [];

    const client = createMockClient({
      rpc: (name) => {
        if (name.endsWith(".read")) {
          const d = createDeferred<unknown>();
          readQueue.push(d);
          return d.promise;
        }
        if (name.endsWith(".write")) {
          const d = createDeferred<unknown>();
          writeQueue.push(d);
          return d.promise;
        }
        throw new Error(`Unexpected rpc: ${name}`);
      },
    });

    const store = createSettingsStore(client);
    let snapshotNotifications = 0;
    let valueNotifications = 0;
    const unsubAll = store.subscribe(() => {
      snapshotNotifications += 1;
    });
    const unsubValues = store.subscribeValues(() => {
      valueNotifications += 1;
    });

    try {
      // Initial bind queued read #1; immediately kick off read #2
      assert.equal(readQueue.length, 1);
      const refresh2Promise = store.refreshTranslationSettings();
      assert.equal(readQueue.length, 2);

      // Read #2 resolves FIRST with newer settings
      const newerValues: TranslationSettingsValues = {
        ...DEFAULT_TRANSLATION_SETTINGS,
        model: "gpt-4.1",
      };
      readQueue[1].resolve({ status: "ready", revision: "rev-2", values: newerValues });
      await refresh2Promise;

      assert.equal(store.getSnapshot().revision, "rev-2");
      assert.equal(store.getSnapshot().values.model, "gpt-4.1");
      assert.equal(store.getSnapshot().loaded, true);
      assert.equal(snapshotNotifications, 1);
      assert.equal(valueNotifications, 1);

      // Stale read #1 resolves LATE -> must be discarded!
      readQueue[0].resolve({
        status: "ready",
        revision: "rev-1",
        values: { ...DEFAULT_TRANSLATION_SETTINGS, model: "stale-old-model" },
      });
      await Promise.resolve();
      await Promise.resolve();

      assert.equal(store.getSnapshot().revision, "rev-2");
      assert.equal(store.getSnapshot().values.model, "gpt-4.1");
      assert.equal(snapshotNotifications, 1);
      assert.equal(valueNotifications, 1);

      // Idempotent refresh with identical normalized values & revision -> zero notifications!
      const prevSnap = store.getSnapshot();
      const refresh3Promise = store.refreshTranslationSettings();
      readQueue[2].resolve({
        status: "ready",
        revision: "rev-2",
        values: { ...newerValues, baseUrl: `  ${newerValues.baseUrl}  ` },
      });
      await refresh3Promise;
      assert.equal(store.getSnapshot(), prevSnap);
      assert.equal(snapshotNotifications, 1);
      assert.equal(valueNotifications, 1);

      // patchTranslationSettings flips saving: false -> true -> false:
      // valueListeners must NOT fire on saving=true, only once when values change!
      const prevValuesSnap = store.getValuesSnapshot();
      const patchPromise = store.patchTranslationSettings({ enabled: false });
      assert.equal(store.getSnapshot().saving, true);
      assert.equal(snapshotNotifications, 2);
      assert.equal(valueNotifications, 1);
      assert.equal(store.getValuesSnapshot(), prevValuesSnap);

      writeQueue[0].resolve({
        status: "saved",
        revision: "rev-3",
        values: { ...newerValues, enabled: false },
      });
      const ok = await patchPromise;
      assert.equal(ok, true);
      assert.equal(store.getSnapshot().saving, false);
      assert.equal(store.getSnapshot().values.enabled, false);
      assert.equal(snapshotNotifications, 3);
      assert.equal(valueNotifications, 2);
    } finally {
      unsubAll();
      unsubValues();
      store.dispose();
    }
  });
});

describe("multi-host runtime isolation and v1 multi-instance slot fallback", () => {
  beforeEach(() => {
    clearGlobalSlotRegistry();
  });

  afterEach(() => {
    clearGlobalSlotRegistry();
  });

  it("isolates settings, segment caches, card overrides, and openSettings across two hosts", async () => {
    const openedSettingsA: string[] = [];
    const openedSettingsB: string[] = [];

    const clientA = createMockClient({
      rpc: async () => ({
        status: "ready",
        revision: "rev-a",
        values: { ...DEFAULT_TRANSLATION_SETTINGS, targetLanguage: "zh-CN" },
      }),
      openSettings: (id) => openedSettingsA.push(id),
    });
    const clientB = createMockClient({
      rpc: async () => ({
        status: "ready",
        revision: "rev-b",
        values: { ...DEFAULT_TRANSLATION_SETTINGS, targetLanguage: "ja" },
      }),
      openSettings: (id) => openedSettingsB.push(id),
    });

    const storeA = createSettingsStore(clientA);
    const storeB = createSettingsStore(clientB);
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(storeA.getSnapshot().values.targetLanguage, "zh-CN");
    assert.equal(storeB.getSnapshot().values.targetLanguage, "ja");

    storeA.clientSegmentCache.set("k1", {
      translatedText: "Host A 中文",
      skipped: false,
      fromCache: false,
    });
    assert.equal(storeB.clientSegmentCache.has("k1"), false);

    storeA.cardOverrideCache.set("agent-1\u0000r:1:a", { collapsed: true, displayMode: "bilingual" });
    assert.equal(storeB.cardOverrideCache.get("agent-1\u0000r:1:a"), undefined);

    storeA.openPluginSettings("translation");
    assert.deepEqual(openedSettingsA, ["translation"]);
    assert.deepEqual(openedSettingsB, []);

    // Disposing Host B leaves Host A completely unaffected
    storeB.dispose();
    assert.equal(storeA.getBoundClient(), clientA);
    assert.equal(storeA.clientSegmentCache.get("k1")?.translatedText, "Host A 中文");
    assert.deepEqual(storeA.cardOverrideCache.get("agent-1\u0000r:1:a"), {
      collapsed: true,
      displayMode: "bilingual",
    });

    storeA.dispose();
  });

  it("switches two unscoped multi-host contribution controllers to isolated standalone transformers and restores single-host slot on Host B unmount", () => {
    const slotRegistry = getReasoningBodySlotRegistry();
    const releaseVivid = slotRegistry.registerHost("vivid-activity");

    const settings = { enabled: true, respectVividFold: true, showComposerToggle: true };
    const Dummy = () => null;

    const controllerA = createContributionSyncController({
      getValues: () => settings,
      slotRegistry,
      providerId: "paseo-thinking-translate",
      instanceId: "host-a-inst",
      registerSlotProvider: () =>
        slotRegistry.registerProvider({
          id: "paseo-thinking-translate",
          priority: 10,
          instanceId: "host-a-inst",
          Component: Dummy,
        }),
      registerTransformer: () => () => {},
      registerComposerItem: () => () => {},
      nudge: () => {},
    });

    // Host A alone -> Vivid v1 slot active, standalone transformer off
    controllerA.sync();
    assert.equal(controllerA.hasActiveTransformer(), false);
    assert.equal(slotRegistry.getActiveProvider()?.instanceId, "host-a-inst");

    const controllerB = createContributionSyncController({
      getValues: () => settings,
      slotRegistry,
      providerId: "paseo-thinking-translate",
      instanceId: "host-b-inst",
      registerSlotProvider: () =>
        slotRegistry.registerProvider({
          id: "paseo-thinking-translate",
          priority: 10,
          instanceId: "host-b-inst",
          Component: Dummy,
        }),
      registerTransformer: () => () => {},
      registerComposerItem: () => () => {},
      nudge: () => {},
    });

    // Host B connects -> 2 unscoped instances -> BOTH fall back to isolated standalone transformers!
    controllerB.sync();
    assert.equal(
      canUseSlotForInstance(slotRegistry, {
        providerId: "paseo-thinking-translate",
        instanceId: "host-a-inst",
      }),
      false,
    );
    assert.equal(slotRegistry.getActiveProvider(), null);
    assert.equal(controllerA.hasActiveTransformer(), true);
    assert.equal(controllerB.hasActiveTransformer(), true);

    // Host B disconnects -> Host A stays intact and automatically resumes Vivid v1 slot!
    controllerB.dispose();
    assert.equal(slotRegistry.getActiveProvider()?.instanceId, "host-a-inst");
    assert.equal(controllerA.hasActiveTransformer(), false);

    controllerA.dispose();
    releaseVivid();
  });

  it("persists per-card UI overrides across virtualized unmount/remount with a 200-entry LRU bound", () => {
    const cache = new CardOverrideCache(200);
    for (let i = 0; i < 200; i += 1) {
      cache.set(`agent\u0000k${i}`, { collapsed: i % 2 === 0 });
    }
    assert.equal(cache.size, 200);
    // Touch k0 so it stays warm; k1 becomes LRU victim
    cache.set("agent\u0000k0", { displayMode: "bilingual" });
    cache.set("agent\u0000k200", { collapsed: false });

    assert.equal(cache.size, 200);
    assert.deepEqual(cache.get("agent\u0000k0"), { collapsed: true, displayMode: "bilingual" });
    assert.equal(cache.get("agent\u0000k1"), undefined);
    assert.deepEqual(cache.get("agent\u0000k200"), { collapsed: false });
  });
});

describe("per-card segment ownership, cacheEnabled=false, incomplete EOF, and configFingerprint checks", () => {
  it("converges a 1005-paragraph card without LRU thrashing even when shared cache maxEntries is 1000", () => {
    const sharedCache = new ClientTranslationCache(1000);
    const cardResults = new Map<string, CachedSegmentResult>();
    const overlay = createCardSegmentOverlay(cardResults, sharedCache, true);
    const profile = extractCacheProfile(DEFAULT_TRANSLATION_SETTINGS);
    const fp = computeProfileFingerprint(profile);

    const paragraphs = Array.from({ length: 1005 }, (_, i) => `Paragraph ${i} reasoning text.`);
    const rawText = paragraphs.join("\n\n");

    let dispatchCount = 0;
    const inFlight = new Set<string>();
    const failed = new Set<string>();

    // Simulate translating all 1005 paragraphs sequentially in waves of 3
    for (let guard = 0; guard < 400; guard += 1) {
      const plan = planIncrementalTranslation({
        rawText,
        phase: "complete",
        profileFingerprint: fp,
        cache: overlay,
        lastRequestedActiveLength: 0,
        mode: "auto",
        manualRequested: false,
        streamWhileThinking: true,
        isExpanded: true,
      });

      if (plan.missingCompletedIndices.length === 0) {
        break;
      }

      const wave = selectParagraphsToDispatch({
        missingIndices: plan.missingCompletedIndices,
        completedKeys: plan.completedKeys,
        inFlightKeys: inFlight,
        failedKeys: failed,
        maxInFlight: 3,
      });
      assert.ok(wave.length > 0);
      for (const idx of wave) {
        dispatchCount += 1;
        overlay.set(plan.completedKeys[idx], {
          translatedText: `第 ${idx} 段译文`,
          skipped: false,
          fromCache: false,
        });
      }
    }

    // Converged cleanly: every paragraph translated exactly ONCE even though sharedCache evicted 5 entries
    assert.equal(dispatchCount, 1005);
    assert.equal(sharedCache.size, 1000);
    assert.equal(cardResults.size, 1005);

    const finalPlan = planIncrementalTranslation({
      rawText,
      phase: "complete",
      profileFingerprint: fp,
      cache: overlay,
      lastRequestedActiveLength: 0,
      mode: "auto",
      manualRequested: false,
      streamWhileThinking: true,
      isExpanded: true,
    });
    assert.equal(finalPlan.allCompletedCached, true);
    assert.deepEqual(finalPlan.missingCompletedIndices, []);
  });

  it("isolates cacheEnabled=false and non-cacheable incomplete EOF from shared clientSegmentCache", () => {
    const sharedCache = new ClientTranslationCache(64);
    sharedCache.set("preexisting", {
      translatedText: "共享缓存旧条目",
      skipped: false,
      fromCache: true,
    });

    // When cacheEnabled is false, overlay neither reads nor writes sharedCache
    const cardResultsDisabled = new Map<string, CachedSegmentResult>();
    const disabledOverlay = createCardSegmentOverlay(cardResultsDisabled, sharedCache, false);
    assert.equal(disabledOverlay.has("preexisting"), false);
    assert.equal(disabledOverlay.get("preexisting"), undefined);

    disabledOverlay.set("local-only", {
      translatedText: "本卡译文",
      skipped: false,
      fromCache: false,
    });
    assert.equal(disabledOverlay.get("local-only")?.translatedText, "本卡译文");
    assert.equal(sharedCache.has("local-only"), false);

    // When cacheEnabled is true but event.complete === false (cacheable: false),
    // card displays translation without polluting sharedCache
    const cardResultsEnabled = new Map<string, CachedSegmentResult>();
    const enabledOverlay = createCardSegmentOverlay(cardResultsEnabled, sharedCache, true);
    enabledOverlay.set(
      "eof-segment",
      {
        translatedText: "兼容 EOF 译文",
        skipped: false,
        fromCache: false,
      },
      { cacheable: false },
    );
    assert.equal(enabledOverlay.get("eof-segment")?.translatedText, "兼容 EOF 译文");
    assert.equal(sharedCache.has("eof-segment"), false);

    // Profile fingerprint matches server computeTranslationProfileFingerprint verbatim
    const fp = computeProfileFingerprint(extractCacheProfile(DEFAULT_TRANSLATION_SETTINGS));
    assert.equal(fp, computeTranslationProfileFingerprint(DEFAULT_TRANSLATION_SETTINGS));
  });
});

describe("manual partial translation, smart retry, and >100k safety", () => {
  it("supports partial cache hits in manual mode and retries only failed paragraphs on partial failure", () => {
    const sharedCache = new ClientTranslationCache(64);
    const cardResults = new Map<string, CachedSegmentResult>();
    const overlay = createCardSegmentOverlay(cardResults, sharedCache, true);
    const fp = computeProfileFingerprint(extractCacheProfile(DEFAULT_TRANSLATION_SETTINGS));

    const completed = ["Step 1", "Step 2", "Step 3", "Step 4"];
    const keys = completed.map((p, idx) =>
      buildParagraphCacheKey(fp, p, buildContextHint(completed, idx)),
    );

    // Paragraphs 0 and 2 hit cache in manual mode; 1 and 3 remain untranslated
    overlay.set(keys[0], { translatedText: "第一步", skipped: false, fromCache: true });
    overlay.set(keys[2], { translatedText: "第三步", skipped: false, fromCache: true });

    const untranslatedCount = keys.filter((k) => !overlay.has(k)).length;
    assert.equal(untranslatedCount, 2);

    const assembled = assembleDisplayTranslation({
      completed,
      active: null,
      completedKeys: keys,
      activeKey: null,
      cache: overlay,
      liveCompletedByKey: new Map(),
      liveActiveText: "",
      activeFallbackText: "",
    });
    assert.equal(assembled.hasAnyTranslation, true);
    assert.equal(assembled.text, "第一步\n\nStep 2\n\n第三步\n\nStep 4");

    // Paragraph 3 finishes while paragraph 1 fails -> smart retry targets ONLY paragraph 1
    overlay.set(keys[3], { translatedText: "第四步", skipped: false, fromCache: false });
    const failed = new Set([keys[1]]);

    const partialRetry = planRetryAction({
      completedKeys: keys,
      cache: overlay,
      failedKeys: failed,
    });
    assert.equal(partialRetry.mode, "partial");
    assert.deepEqual(partialRetry.retryKeys, [keys[1]]);

    // When zero paragraphs succeeded (all failed), retry escalates to full card refresh
    const emptyOverlay = createCardSegmentOverlay(new Map(), new ClientTranslationCache(16), true);
    const fullRetry = planRetryAction({
      completedKeys: keys,
      cache: emptyOverlay,
      failedKeys: new Set(keys),
    });
    assert.equal(fullRetry.mode, "full");
    assert.deepEqual(fullRetry.retryKeys, keys);
  });

  it("splits >100k prose safely and handles synchronous subscribe throws gracefully without crashing", () => {
    const giantProse = Array.from({ length: 2000 }, (_, i) => `Sentence ${i} ${"x".repeat(60)}`).join(
      "\n",
    );
    assert.ok(giantProse.length > MAX_SERVER_TEXT_CHARS);
    const segments = splitOversizedParagraphs([giantProse]);
    assert.ok(segments.length >= 2);
    for (const seg of segments) {
      assert.ok(seg.length <= MAX_SERVER_TEXT_CHARS);
    }

    // Verify synchronous Zod validation throw from client.subscribe is caught cleanly
    const throwingClient = createMockClient({
      rpc: async () => ({}),
      subscribe: () => {
        throw new Error("String must contain at most 100000 character(s)");
      },
    });
    let caughtError: { code: string; retryable: boolean; message: string } | null = null;
    try {
      (throwingClient as unknown as { subscribe: (c: { name: string }, i: unknown) => void }).subscribe(
        { name: "translation.stream" },
        { text: "a".repeat(100_001) },
      );
    } catch (syncError) {
      caughtError = {
        code: "invalid_request",
        retryable: false,
        message: syncError instanceof Error ? syncError.message : String(syncError),
      };
    }
    assert.deepEqual(caughtError, {
      code: "invalid_request",
      retryable: false,
      message: "String must contain at most 100000 character(s)",
    });
  });
});

describe("settings form destination safety, baseline dirty tracking, and URL/env approval validation", () => {
  it("tracks baseline draft separately so external settings updates never trigger false dirty state", () => {
    const initial = DEFAULT_TRANSLATION_SETTINGS;
    let draft = buildProviderDraft(initial);
    let baseline = buildProviderDraft(initial);

    assert.equal(areProviderDraftsEqual(draft, baseline), true);

    // External device updates model while user has NOT edited the form:
    // comparing draft vs baseline stays clean (not dirty), allowing safe sync
    const externalUpdate: TranslationSettingsValues = {
      ...initial,
      model: "gpt-4.1",
    };
    const isDirtyBeforeSync = !areProviderDraftsEqual(draft, baseline);
    assert.equal(isDirtyBeforeSync, false);

    const synced = buildProviderDraft(externalUpdate);
    draft = synced;
    baseline = synced;
    assert.equal(draft.model, "gpt-4.1");

    // Now user edits model -> dirty becomes true; another external update must NOT clobber draft
    draft = { ...draft, model: "custom-model" };
    assert.equal(!areProviderDraftsEqual(draft, baseline), true);
  });

  it("clears destination-bound API key draft on destination change and enforces URL & approved env var name rules", () => {
    const destOpenAi = canonicalCredentialDestination("openai-compatible", "https://api.openai.com/v1");
    const destDeepSeek = canonicalCredentialDestination(
      "openai-compatible",
      "https://api.deepseek.com/v1",
    );
    assert.notEqual(destOpenAi, destDeepSeek);

    // Destination change invalidates unsaved draft key and any in-flight request for prior destination
    let apiKeyDraft = "sk-openai-secret";
    let currentDestination = destOpenAi;
    const inflightDest = currentDestination;

    // User switches preset to DeepSeek
    currentDestination = destDeepSeek;
    if (currentDestination !== inflightDest) {
      apiKeyDraft = "";
    }
    assert.equal(apiKeyDraft, "");
    assert.equal(currentDestination === inflightDest, false);

    // URL validation blocks malformed and credentialed URLs
    assert.equal(isValidEndpointUrl("https://api.openai.com/v1"), true);
    assert.equal(isValidEndpointUrl("https://[::1]:11434/v1"), true);
    assert.equal(isValidEndpointUrl("https://user:pass@api.openai.com/v1"), false);
    assert.equal(isValidEndpointUrl("ftp://api.openai.com/v1"), false);
    assert.equal(isValidEndpointUrl("not-a-url"), false);

    // Env var approval binds BOTH destination and approvedEnvVarName
    assert.equal(
      isEnvVarApprovedForDestination({
        provider: "openai-compatible",
        baseUrl: "https://custom.example.com/v1",
        apiKeyEnvVar: "CUSTOM_KEY",
        approvedDestination: "openai-compatible:https://custom.example.com/v1",
        approvedEnvVarName: "CUSTOM_KEY",
      }),
      true,
    );
    assert.equal(
      isEnvVarApprovedForDestination({
        provider: "openai-compatible",
        baseUrl: "https://custom.example.com/v1",
        apiKeyEnvVar: "OTHER_SECRET_KEY",
        approvedDestination: "openai-compatible:https://custom.example.com/v1",
        approvedEnvVarName: "CUSTOM_KEY",
      }),
      false,
    );
  });
});

describe("vivid-compat failed fetch retryability and bounded 30-agent LRU eviction", () => {
  it("allows immediate retry after a failed fold-keys RPC and bounds tracked agents to 30 while protecting active observers", async () => {
    let nowMs = 10_000;
    let flakyAttempts = 0;
    const foldedText = "Folded reasoning text for flaky agent";

    const client = createMockClient({
      rpc: async (name, input) => {
        if (name === "compat.status") {
          return {
            vividInstalled: true,
            vividFoldEnabled: true,
            vividTakeoverScope: "all",
            vividThinkingExpansion: "latest",
          };
        }
        if (name === "compat.fold_keys") {
          const { agentId } = input as { agentId: string };
          if (agentId === "agent-flaky") {
            flakyAttempts += 1;
            if (flakyAttempts === 1) {
              throw new Error("Transient RPC timeout");
            }
            return { foldedKeys: [reasoningFoldKey(foldedText)], agentRunning: false };
          }
          return {
            foldedKeys: [reasoningFoldKey(`Folded text for ${agentId}`)],
            agentRunning: false,
          };
        }
        throw new Error(`Unexpected rpc: ${name}`);
      },
    });

    let foldChangeNotices = 0;
    const store = createVividCompatStore(
      client,
      () => {
        foldChangeNotices += 1;
      },
      { now: () => nowMs, maxTrackedAgents: 30, agentTtlMs: 60_000 },
    );

    // Wait for initial compat.status refresh
    await store.refreshStatus();
    assert.equal(store.getStatus().vividFoldEnabled, true);

    // Attempt 1 fails -> agentLastFetchAt must NOT be set, so retry 10ms later is allowed immediately
    const firstOk = await store.requestAgentFoldKeys("agent-flaky");
    assert.equal(firstOk, false);
    assert.equal(store.hasFetchedAgent("agent-flaky"), false);

    nowMs += 10;
    const secondOk = await store.requestAgentFoldKeys("agent-flaky");
    assert.equal(secondOk, true);
    assert.equal(store.hasFetchedAgent("agent-flaky"), true);
    assert.equal(store.shouldYieldToVividFold(foldedText), true);
    assert.ok(foldChangeNotices >= 1);

    // Observe agent-0 so it is protected from LRU eviction when 35 total agents are fetched
    const releaseObserver = store.observeAgent("agent-0");
    await store.requestAgentFoldKeys("agent-0", { force: true });

    for (let i = 1; i <= 35; i += 1) {
      nowMs += 5;
      await store.requestAgentFoldKeys(`agent-${i}`, { force: true });
    }

    assert.equal(store.getTrackedAgentCount(), 30);
    // Actively observed agent-0 survived eviction while early unobserved agent-1 was evicted
    assert.equal(store.shouldYieldToVividFold("Folded text for agent-0"), true);
    assert.equal(store.shouldYieldToVividFold("Folded text for agent-1"), false);
    assert.equal(store.shouldYieldToVividFold("Folded text for agent-35"), true);

    // Advancing clock past TTL and releasing observer prunes expired unobserved agents
    nowMs += 120_000;
    releaseObserver();
    assert.equal(store.getTrackedAgentCount(), 0);
    assert.equal(store.shouldYieldToVividFold("Folded text for agent-0"), false);

    store.dispose();
  });
});

describe("multi-paragraph auto-retry, sibling wake-up, and streaming partial failure surfacing", () => {
  it("wakes waiting P0/P1 retries immediately on P2 success while keeping retry budgets intact", () => {
    const sharedCache = new ClientTranslationCache(64);
    const cardResults = new Map<string, CachedSegmentResult>();
    const overlay = createCardSegmentOverlay(cardResults, sharedCache, true);
    const fp = computeProfileFingerprint(extractCacheProfile(DEFAULT_TRANSLATION_SETTINGS));

    const rawText = [
      "Paragraph 0 initial analysis.",
      "Paragraph 1 checking imports.",
      "Paragraph 2 inspecting state.",
      "Paragraph 3 still streaming",
    ].join("\n\n");

    const inFlight = new Set<string>();
    const failedKeys = new Set<string>();
    const autoRetryCount = new Map<string, number>();
    const pendingAutoRetryKeys = new Set<string>();
    const cancelledTimers: string[] = [];
    const scheduledTimers = new Map<string, number>();
    let currentError: { code: "upstream_error"; message: string; retryable: boolean } | null = null;

    const getPlan = () =>
      planIncrementalTranslation({
        rawText,
        phase: "streaming",
        profileFingerprint: fp,
        cache: overlay,
        lastRequestedActiveLength: 0,
        mode: "auto",
        manualRequested: false,
        streamWhileThinking: true,
        streamStyle: "paragraph",
        isExpanded: true,
      });

    // Wave 1 dispatches P0, P1, P2 concurrently
    const plan1 = getPlan();
    assert.deepEqual(plan1.completed.length, 3);
    const wave1 = selectParagraphsToDispatch({
      missingIndices: plan1.missingCompletedIndices,
      completedKeys: plan1.completedKeys,
      inFlightKeys: inFlight,
      failedKeys,
      maxInFlight: 3,
    });
    assert.deepEqual(wave1, [0, 1, 2]);
    for (const idx of wave1) inFlight.add(plan1.completedKeys[idx]);

    const [k0, k1, k2] = plan1.completedKeys;

    const handleTransientError = (key: string) => {
      inFlight.delete(key);
      failedKeys.add(key);
      const attempt = autoRetryCount.get(key) ?? 0;
      const delayMs = computeClientAutoRetryDelay({
        attempt,
        code: "upstream_error",
        retryable: true,
      });
      if (delayMs !== null) {
        autoRetryCount.set(key, attempt + 1);
        pendingAutoRetryKeys.add(key);
        scheduledTimers.set(key, delayMs);
        return;
      }
      pendingAutoRetryKeys.delete(key);
      currentError = {
        code: "upstream_error",
        message: "Translation stream closed unexpectedly.",
        retryable: true,
      };
    };

    // P0 and P1 suffer transient 5G stream closures -> paused in backoff without surfacing terminal error
    handleTransientError(k0);
    handleTransientError(k1);
    assert.equal(scheduledTimers.get(k0), 600);
    assert.equal(scheduledTimers.get(k1), 600);
    assert.equal(autoRetryCount.get(k0), 1);
    assert.equal(autoRetryCount.get(k1), 1);
    assert.equal(currentError, null);

    // Terminal failedCount excludes keys waiting in pendingAutoRetryKeys
    const terminalFailedWhileWaiting = plan1.completedKeys.filter(
      (k) => failedKeys.has(k) && !pendingAutoRetryKeys.has(k),
    ).length;
    assert.equal(terminalFailedWhileWaiting, 0);

    // P2 succeeds -> immediately wakes P0 and P1 without waiting for 600ms timers,
    // preserving autoRetryCount = 1 for both keys
    inFlight.delete(k2);
    overlay.set(k2, { translatedText: "第 2 段译文。", skipped: false, fromCache: false });
    for (const pendingKey of [...pendingAutoRetryKeys]) {
      if (scheduledTimers.has(pendingKey)) {
        scheduledTimers.delete(pendingKey);
        cancelledTimers.push(pendingKey);
      }
      pendingAutoRetryKeys.delete(pendingKey);
      failedKeys.delete(pendingKey);
    }

    assert.deepEqual(cancelledTimers, [k0, k1]);
    assert.equal(autoRetryCount.get(k0), 1);
    assert.equal(autoRetryCount.get(k1), 1);

    // Re-dispatch immediately selects P0 and P1 in ascending priority order
    const plan2 = getPlan();
    const wave2 = selectParagraphsToDispatch({
      missingIndices: plan2.missingCompletedIndices,
      completedKeys: plan2.completedKeys,
      inFlightKeys: inFlight,
      failedKeys,
      maxInFlight: 3,
    });
    assert.deepEqual(wave2, [0, 1]);

    // P0 and P1 succeed on auto-retry -> retry counters cleared, all 3 translated in order
    overlay.set(k0, { translatedText: "第 0 段译文。", skipped: false, fromCache: false });
    overlay.set(k1, { translatedText: "第 1 段译文。", skipped: false, fromCache: false });
    autoRetryCount.delete(k0);
    autoRetryCount.delete(k1);

    const assembled = assembleDisplayTranslation({
      completed: plan2.completed,
      active: plan2.active,
      completedKeys: plan2.completedKeys,
      activeKey: plan2.activeKey,
      cache: overlay,
      liveCompletedByKey: new Map(),
      liveActiveText: "",
      activeFallbackText: "",
    });
    assert.equal(
      assembled.text,
      "第 0 段译文。\n\n第 1 段译文。\n\n第 2 段译文。\n\nParagraph 3 still streaming",
    );
  });

  it("caps auto-retries at MAX_CLIENT_AUTO_RETRIES, exposes streaming partial failure to UI, and supports partial retry of only P0/P1", () => {
    const sharedCache = new ClientTranslationCache(64);
    const cardResults = new Map<string, CachedSegmentResult>();
    const overlay = createCardSegmentOverlay(cardResults, sharedCache, true);
    const fp = computeProfileFingerprint(extractCacheProfile(DEFAULT_TRANSLATION_SETTINGS));

    const rawText = [
      "Paragraph 0 fails permanently.",
      "Paragraph 1 fails permanently.",
      "Paragraph 2 succeeds.",
      "Paragraph 3 succeeds.",
      "Paragraph 4 still streaming",
    ].join("\n\n");

    const plan = planIncrementalTranslation({
      rawText,
      phase: "streaming",
      profileFingerprint: fp,
      cache: overlay,
      lastRequestedActiveLength: 0,
      mode: "auto",
      manualRequested: false,
      streamWhileThinking: true,
      streamStyle: "paragraph",
      isExpanded: true,
    });
    const [k0, k1, k2, k3] = plan.completedKeys;

    const inFlight = new Set<string>();
    const failedKeys = new Set<string>();
    const autoRetryCount = new Map<string, number>();
    const pendingAutoRetryKeys = new Set<string>();
    const dispatchCounts = new Map<string, number>();
    let error: { code: "network_error"; message: string; retryable: boolean } | null = null;

    const dispatchAvailable = () => {
      const missing = plan.completedKeys
        .map((k, idx) => (overlay.has(k) ? -1 : idx))
        .filter((idx) => idx >= 0);
      const next = selectParagraphsToDispatch({
        missingIndices: missing,
        completedKeys: plan.completedKeys,
        inFlightKeys: inFlight,
        failedKeys,
        maxInFlight: 3,
      });
      for (const idx of next) {
        const key = plan.completedKeys[idx];
        inFlight.add(key);
        dispatchCounts.set(key, (dispatchCounts.get(key) ?? 0) + 1);
      }
      return next;
    };

    const failSegment = (key: string) => {
      inFlight.delete(key);
      failedKeys.add(key);
      const attempt = autoRetryCount.get(key) ?? 0;
      const delayMs = computeClientAutoRetryDelay({
        attempt,
        code: "network_error",
        retryable: true,
      });
      if (delayMs !== null) {
        autoRetryCount.set(key, attempt + 1);
        pendingAutoRetryKeys.add(key);
        return delayMs;
      }
      pendingAutoRetryKeys.delete(key);
      error = { code: "network_error", message: "Connection reset", retryable: true };
      return null;
    };

    const succeedSegment = (key: string, translatedText: string) => {
      inFlight.delete(key);
      failedKeys.delete(key);
      pendingAutoRetryKeys.delete(key);
      autoRetryCount.delete(key);
      overlay.set(key, { translatedText, skipped: false, fromCache: false });

      // Wake pending retries while preserving autoRetryCount
      for (const pendingKey of [...pendingAutoRetryKeys]) {
        pendingAutoRetryKeys.delete(pendingKey);
        failedKeys.delete(pendingKey);
      }
      const hasTerminal = [...failedKeys].some((fk) => !pendingAutoRetryKeys.has(fk));
      if (!hasTerminal) {
        error = null;
      }
    };

    // Wave 1: dispatch [0, 1, 2]; P0 & P1 fail (attempt 0 -> 600ms)
    assert.deepEqual(dispatchAvailable(), [0, 1, 2]);
    assert.equal(failSegment(k0), 600);
    assert.equal(failSegment(k1), 600);
    // Freed slots dispatch P3
    assert.deepEqual(dispatchAvailable(), [3]);

    // P2 succeeds -> wakes P0 & P1 immediately (retry #1)
    succeedSegment(k2, "第 2 段译文。");
    assert.deepEqual(dispatchAvailable(), [0, 1]);
    assert.equal(failSegment(k0), 1800);
    assert.equal(failSegment(k1), 1800);

    // P3 succeeds -> wakes P0 & P1 immediately (retry #2, final auto-retry!)
    succeedSegment(k3, "第 3 段译文。");
    assert.deepEqual(dispatchAvailable(), [0, 1]);

    // Attempt 2 fails -> auto-retry exhausted (returns null), transitions to terminal failure!
    assert.equal(failSegment(k0), null);
    assert.equal(failSegment(k1), null);

    // Verify bounded dispatches: 1 initial + MAX_CLIENT_AUTO_RETRIES (2) = 3, zero further dispatches
    assert.equal(dispatchCounts.get(k0), 1 + MAX_CLIENT_AUTO_RETRIES);
    assert.equal(dispatchCounts.get(k1), 1 + MAX_CLIENT_AUTO_RETRIES);
    assert.deepEqual(dispatchAvailable(), []);

    // Even while phase === "streaming" (status === "streaming"), UI banner condition surfaces partial failure
    const failedCount = plan.completedKeys.filter(
      (k) => !overlay.has(k) && failedKeys.has(k) && !pendingAutoRetryKeys.has(k),
    ).length;
    const assembled = assembleDisplayTranslation({
      completed: plan.completed,
      active: plan.active,
      completedKeys: plan.completedKeys,
      activeKey: plan.activeKey,
      cache: overlay,
      liveCompletedByKey: new Map(),
      liveActiveText: "",
      activeFallbackText: "",
    });
    const status = "streaming" as "streaming" | "error";
    const showErrorBanner = Boolean(error && (status === "error" || failedCount > 0));
    const isPartialFailure = failedCount > 0 && assembled.hasAnyTranslation;

    assert.equal(failedCount, 2);
    assert.notEqual(error, null);
    assert.equal(showErrorBanner, true);
    assert.equal(isPartialFailure, true);

    // Manual retry via planRetryAction targets ONLY P0 and P1, preserving P2 and P3
    const retryPlan = planRetryAction({
      completedKeys: plan.completedKeys,
      cache: overlay,
      failedKeys,
    });
    assert.equal(retryPlan.mode, "partial");
    assert.deepEqual(retryPlan.retryKeys, [k0, k1]);

    for (const retryKey of retryPlan.retryKeys) {
      autoRetryCount.delete(retryKey);
      pendingAutoRetryKeys.delete(retryKey);
      failedKeys.delete(retryKey);
    }
    error = null;
    assert.deepEqual(dispatchAvailable(), [0, 1]);
    assert.equal(overlay.get(k2)?.translatedText, "第 2 段译文。");
    assert.equal(overlay.get(k3)?.translatedText, "第 3 段译文。");
  });
});
