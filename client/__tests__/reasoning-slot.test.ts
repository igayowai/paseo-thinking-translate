import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  getReasoningBodySlotRegistry,
  REASONING_BODY_SLOT_SYMBOL,
  type ReasoningBodySlotProvider,
} from "../reasoning-slot.ts";

const DummyComponent = () => null;

function clearGlobalRegistry(): void {
  const hostGlobal = globalThis as Record<PropertyKey, unknown>;
  delete hostGlobal[REASONING_BODY_SLOT_SYMBOL];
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
});
