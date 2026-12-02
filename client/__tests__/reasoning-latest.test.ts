import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reasoningFoldKey } from "../../shared/text.ts";
import {
  createReasoningLatestTracker,
  DEFAULT_HISTORICAL_TAIL_WINDOW_MS,
  isHistoricalCompletedItem,
} from "../reasoning-latest.ts";

describe("client/reasoning-latest.ts monotonic high-water tracker", () => {
  it("keeps older cards collapsed when latest card unmounts during upward virtualized scroll and restores latest on remount", async () => {
    const tracker = createReasoningLatestTracker();
    const agentId = "agent-scroll";

    const card1 = {
      agentId,
      timestampMs: 1000,
      identityKey: reasoningFoldKey("Step 1 reasoning text"),
      isStreaming: false,
    };
    const card2 = {
      agentId,
      timestampMs: 2000,
      identityKey: reasoningFoldKey("Step 2 reasoning text"),
      isStreaming: false,
    };
    const card3 = {
      agentId,
      timestampMs: 3000,
      identityKey: reasoningFoldKey("Step 3 latest reasoning text"),
      isStreaming: false,
    };

    let card1Notified = 0;
    let card2Notified = 0;
    const unsub1 = tracker.subscribe(agentId, () => {
      card1Notified += 1;
    });
    const unsub2 = tracker.subscribe(agentId, () => {
      card2Notified += 1;
    });
    const unsub3 = tracker.subscribe(agentId, () => {});

    // Mount Card 1, Card 2, Card 3
    assert.equal(tracker.note(card1), true);
    assert.equal(tracker.isLatest(card1), true);

    assert.equal(tracker.note(card2), true);
    assert.equal(tracker.isLatest(card2), true);
    assert.equal(tracker.isLatest(card1), false);

    assert.equal(tracker.note(card3), true);
    assert.equal(tracker.isLatest(card3), true);
    assert.equal(tracker.isLatest(card2), false);
    assert.equal(tracker.isLatest(card1), false);

    // Coalesced microtask notification fires once per subscriber for the synchronous batch
    await Promise.resolve();
    assert.equal(card1Notified, 1);
    assert.equal(card2Notified, 1);

    // Simulate virtual list scrolling up: unmount Card 3 and Card 1
    unsub3();
    unsub1();

    // High-water mark must not regress after Card 3 unmounts
    assert.deepEqual(tracker.getHighWater(agentId), {
      timestampMs: 3000,
      identityKey: card3.identityKey,
      isStreaming: false,
    });
    assert.equal(tracker.isLatest(card2), false);

    // Card 1 scrolls back into viewport and mounts again
    const unsub1Again = tracker.subscribe(agentId, () => {});
    assert.equal(tracker.note(card1), false);
    assert.equal(tracker.isLatest(card1), false);
    assert.equal(tracker.isLatest(card2), false);

    // User scrolls back down: Card 3 remounts with the same timestamp and content
    assert.equal(tracker.note(card3), false);
    assert.equal(tracker.isLatest(card3), true);
    assert.equal(tracker.isLatest(card2), false);
    assert.equal(tracker.isLatest(card1), false);

    unsub1Again();
    unsub2();
  });

  it("treats historical completed cards scrolled into view after non-reasoning turns as non-latest without polluting high-water", () => {
    const tracker = createReasoningLatestTracker();
    const agentId = "agent-history";
    const now = Date.parse("2026-12-01T10:00:00.000Z");

    // Helper predicate checks
    assert.equal(isHistoricalCompletedItem(now - 60_001, false, now), true);
    assert.equal(
      isHistoricalCompletedItem(now - DEFAULT_HISTORICAL_TAIL_WINDOW_MS, false, now),
      false,
    );
    assert.equal(isHistoricalCompletedItem(now - 3_600_000, true, now), false);
    assert.equal(isHistoricalCompletedItem(now - 3_600_000, false, null), false);
    assert.equal(isHistoricalCompletedItem(0, false, now), false);

    // Scrolling up into a 30-minute-old reasoning block when high-water is empty
    const halfHourOldCard = {
      agentId,
      timestampMs: now - 30 * 60_000,
      identityKey: reasoningFoldKey("Half-hour old reasoning"),
      isStreaming: false,
      agentLastActivityMs: now,
    };

    assert.equal(tracker.note(halfHourOldCard), false);
    assert.equal(tracker.isLatest(halfHourOldCard), false);
    assert.equal(tracker.getHighWater(agentId), null);

    // Yesterday's completed session whose last reasoning is within <= 60s of agent.lastActivityAt
    const yesterdayAgentId = "agent-yesterday";
    const yesterdayActivityMs = Date.parse("2026-11-30T18:00:00.000Z");
    const boundaryTailCard = {
      agentId: yesterdayAgentId,
      timestampMs: yesterdayActivityMs - 60_000,
      identityKey: reasoningFoldKey("Final reasoning of yesterday's session"),
      isStreaming: false,
      agentLastActivityMs: yesterdayActivityMs,
    };

    assert.equal(tracker.note(boundaryTailCard), true);
    assert.equal(tracker.isLatest(boundaryTailCard), true);
    assert.deepEqual(tracker.getHighWater(yesterdayAgentId), {
      timestampMs: boundaryTailCard.timestampMs,
      identityKey: boundaryTailCard.identityKey,
      isStreaming: false,
    });
  });

  it("keeps the first locked completed winner stable when multiple completed cards share the same timestamp", () => {
    const tracker = createReasoningLatestTracker();
    const agentId = "agent-same-ts";
    const sharedTs = 1_700_000_000_000;

    const cardA = {
      agentId,
      timestampMs: sharedTs,
      identityKey: reasoningFoldKey("First reasoning block in same millisecond"),
      isStreaming: false,
    };
    const cardB = {
      agentId,
      timestampMs: sharedTs,
      identityKey: reasoningFoldKey("Second reasoning block in same millisecond"),
      isStreaming: false,
    };

    let notifyCount = 0;
    const unsub = tracker.subscribe(agentId, () => {
      notifyCount += 1;
    });

    assert.equal(tracker.note(cardA), true);
    tracker.flushNotifications();
    assert.equal(notifyCount, 1);
    assert.equal(tracker.isLatest(cardA), true);

    // Second card with identical timestamp must NOT steal winner or expand simultaneously
    assert.equal(tracker.note(cardB), false);
    tracker.flushNotifications();
    assert.equal(notifyCount, 1);
    assert.equal(tracker.isLatest(cardA), true);
    assert.equal(tracker.isLatest(cardB), false);
    assert.equal(tracker.getHighWater(agentId)?.identityKey, cardA.identityKey);

    unsub();
  });

  it("advances high-water for a new streaming reasoning block, demotes older card via microtask, and locks smoothly on completion", async () => {
    const tracker = createReasoningLatestTracker();
    const agentId = "agent-streaming";

    const oldCompleted = {
      agentId,
      timestampMs: 5000,
      identityKey: reasoningFoldKey("Older completed thought"),
      isStreaming: false,
    };
    assert.equal(tracker.note(oldCompleted), true);
    assert.equal(tracker.isLatest(oldCompleted), true);

    let oldCardNotifications = 0;
    let observedOldIsLatestDuringNotify: boolean | null = null;
    const unsubOld = tracker.subscribe(agentId, () => {
      oldCardNotifications += 1;
      observedOldIsLatestDuringNotify = tracker.isLatest(oldCompleted);
    });

    // New streaming card arrives at t=6000
    const streamingCard = {
      agentId,
      timestampMs: 6000,
      identityKey: "streaming",
      isStreaming: true,
    };
    assert.equal(tracker.note(streamingCard), true);
    // Synchronous snapshot is immediately accurate
    assert.equal(tracker.isLatest(streamingCard), true);
    assert.equal(tracker.isLatest(oldCompleted), false);
    // Notification has not run synchronously (avoids cross-component setState during render)
    assert.equal(oldCardNotifications, 0);

    // Subsequent streaming token ticks with fixed "streaming" key must NOT rebroadcast
    assert.equal(tracker.note(streamingCard), false);

    await Promise.resolve();
    assert.equal(oldCardNotifications, 1);
    assert.equal(observedOldIsLatestDuringNotify, false);

    // Streaming card finishes (phase -> "complete") with final content identityKey
    const completedNewCard = {
      agentId,
      timestampMs: 6000,
      identityKey: reasoningFoldKey("Full final streamed thought"),
      isStreaming: false,
    };
    assert.equal(tracker.note(completedNewCard), true);
    assert.equal(tracker.isLatest(completedNewCard), true);
    assert.equal(tracker.isLatest(oldCompleted), false);
    assert.deepEqual(tracker.getHighWater(agentId), {
      timestampMs: 6000,
      identityKey: completedNewCard.identityKey,
      isStreaming: false,
    });

    await Promise.resolve();
    assert.equal(oldCardNotifications, 2);
    assert.equal(observedOldIsLatestDuringNotify, false);

    unsubOld();
  });

  it("isolates state per agent, evicts least-recently-used agents, and resets pending notifications on clear()", async () => {
    const tracker = createReasoningLatestTracker({ maxAgents: 2 });

    const a1 = {
      agentId: "agent-1",
      timestampMs: 1000,
      identityKey: reasoningFoldKey("A1"),
      isStreaming: false,
    };
    const a2 = {
      agentId: "agent-2",
      timestampMs: 500,
      identityKey: reasoningFoldKey("A2"),
      isStreaming: false,
    };
    const a3 = {
      agentId: "agent-3",
      timestampMs: 2000,
      identityKey: reasoningFoldKey("A3"),
      isStreaming: false,
    };

    let a1Notified = 0;
    let a2Notified = 0;
    const unsub1 = tracker.subscribe("agent-1", () => {
      a1Notified += 1;
    });
    const unsub2 = tracker.subscribe("agent-2", () => {
      a2Notified += 1;
    });

    // Cross-agent isolation: updating agent-2 must not notify agent-1 or demote agent-1
    assert.equal(tracker.note(a1), true);
    tracker.flushNotifications();
    assert.equal(a1Notified, 1);
    assert.equal(a2Notified, 0);

    assert.equal(tracker.note(a2), true);
    tracker.flushNotifications();
    assert.equal(a1Notified, 1);
    assert.equal(a2Notified, 1);
    assert.equal(tracker.isLatest(a1), true);
    assert.equal(tracker.isLatest(a2), true);

    // Touch agent-1 so agent-2 becomes the LRU entry, then insert agent-3
    assert.equal(tracker.note(a1), false);
    assert.equal(tracker.note(a3), true);
    tracker.flushNotifications();

    assert.ok(tracker.getHighWater("agent-1") !== null);
    assert.equal(tracker.getHighWater("agent-2"), null);
    assert.ok(tracker.getHighWater("agent-3") !== null);

    // Pending microtask notification is dropped when clear() is called before microtask runs
    const a1Newer = {
      agentId: "agent-1",
      timestampMs: 3000,
      identityKey: reasoningFoldKey("A1 newer"),
      isStreaming: false,
    };
    assert.equal(tracker.note(a1Newer), true);
    tracker.clear();

    await Promise.resolve();
    assert.equal(a1Notified, 1);
    assert.equal(tracker.getHighWater("agent-1"), null);
    assert.equal(tracker.getHighWater("agent-3"), null);
    // On an empty tracker (first frame before useLayoutEffect commits note()), a non-historical
    // card is provisionally latest so initial render avoids collapsed -> expanded flicker.
    assert.equal(tracker.isLatest(a1Newer), true);

    unsub1();
    unsub2();
  });

  it("breaks same-timestamp ties strictly in favor of streaming and never marks two distinct cards latest", () => {
    const tracker = createReasoningLatestTracker();
    const agentId = "agent-stream-tie";
    const sharedTs = 1_700_000_050_000;

    const completedCard = {
      agentId,
      timestampMs: sharedTs,
      identityKey: reasoningFoldKey("Completed block at same ms"),
      isStreaming: false,
      wasStreaming: false,
    };
    const streamingCardA = {
      agentId,
      timestampMs: sharedTs,
      identityKey: "streaming:1",
      isStreaming: true,
    };
    const streamingCardB = {
      agentId,
      timestampMs: sharedTs,
      identityKey: "streaming:2",
      isStreaming: true,
    };

    // Completed card commits first
    assert.equal(tracker.note(completedCard), true);
    assert.equal(tracker.isLatest(completedCard), true);
    // Before streamingCardA commits in useLayoutEffect, first-frame check already sees it beat complete
    assert.equal(tracker.isLatest(streamingCardA), true);

    // Once streamingCardA commits, complete card is strictly demoted
    assert.equal(tracker.note(streamingCardA), true);
    assert.equal(tracker.isLatest(streamingCardA), true);
    assert.equal(tracker.isLatest(completedCard), false);

    // An unrelated already-completed card mounting at the same timestamp must NOT overwrite streamingCardA
    const anotherCompleted = {
      agentId,
      timestampMs: sharedTs,
      identityKey: reasoningFoldKey("Another completed block at same ms"),
      isStreaming: false,
      wasStreaming: false,
    };
    assert.equal(tracker.note(anotherCompleted), false);
    assert.equal(tracker.isLatest(streamingCardA), true);
    assert.equal(tracker.isLatest(anotherCompleted), false);

    // A second streaming card at the exact same timestamp cannot also be latest simultaneously
    assert.equal(tracker.note(streamingCardB), false);
    assert.equal(tracker.isLatest(streamingCardA), true);
    assert.equal(tracker.isLatest(streamingCardB), false);

    // An older streaming card must NOT be marked latest when high-water is already newer
    const olderStreaming = {
      agentId,
      timestampMs: sharedTs - 1000,
      identityKey: "streaming:old",
      isStreaming: true,
    };
    assert.equal(tracker.isLatest(olderStreaming), false);
  });

  it("provides accurate first-frame isLatest before note() commits in useLayoutEffect", () => {
    const tracker = createReasoningLatestTracker();
    const now = Date.parse("2026-12-02T12:00:00.000Z");

    // Non-historical first card on a fresh agent -> provisionally true on frame 1
    assert.equal(
      tracker.isLatest({
        agentId: "agent-fresh",
        timestampMs: now - 5_000,
        identityKey: reasoningFoldKey("Fresh thought"),
        isStreaming: false,
        agentLastActivityMs: now,
      }),
      true,
    );

    // Historical card on a fresh agent -> strictly false on frame 1
    assert.equal(
      tracker.isLatest({
        agentId: "agent-fresh",
        timestampMs: now - 10 * 60_000,
        identityKey: reasoningFoldKey("Ancient thought"),
        isStreaming: false,
        agentLastActivityMs: now,
      }),
      false,
    );
  });
});
