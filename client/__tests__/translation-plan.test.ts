import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractPreviewLine,
  partitionStreamingParagraphs,
  splitReasoningParagraphs,
} from "../../shared/text.ts";
import {
  assembleDisplayTranslation,
  buildContextHint,
  buildParagraphCacheKey,
  ClientTranslationCache,
  computeCacheHitRate,
  computeProfileFingerprint,
  formatBytes,
  planIncrementalTranslation,
  shouldTriggerActiveTailTranslation,
  type TranslationCacheProfile,
} from "../translation-plan.ts";

const BASE_PROFILE: TranslationCacheProfile = {
  targetLanguage: "zh-CN",
  provider: "openai-compatible",
  baseUrl: "https://api.openai.com/v1",
  model: "gpt-4.1-mini",
  customPrompt: "",
  skipSameLanguage: true,
};

describe("computeProfileFingerprint & buildParagraphCacheKey", () => {
  it("produces stable fingerprints and invalidates on any config change", () => {
    const base = computeProfileFingerprint(BASE_PROFILE);
    assert.equal(base, computeProfileFingerprint({ ...BASE_PROFILE }));

    assert.notEqual(
      base,
      computeProfileFingerprint({ ...BASE_PROFILE, targetLanguage: "ja" }),
    );
    assert.notEqual(
      base,
      computeProfileFingerprint({ ...BASE_PROFILE, provider: "anthropic" }),
    );
    assert.notEqual(
      base,
      computeProfileFingerprint({ ...BASE_PROFILE, model: "deepseek-chat" }),
    );
    assert.notEqual(
      base,
      computeProfileFingerprint({ ...BASE_PROFILE, customPrompt: "Use concise Chinese." }),
    );
    assert.notEqual(
      base,
      computeProfileFingerprint({ ...BASE_PROFILE, skipSameLanguage: false }),
    );

    const keyA = buildParagraphCacheKey(base, "First paragraph");
    const keyB = buildParagraphCacheKey(
      computeProfileFingerprint({ ...BASE_PROFILE, model: "gpt-4.1" }),
      "First paragraph",
    );
    assert.notEqual(keyA, keyB);
  });
});

describe("ClientTranslationCache", () => {
  it("evicts least recently used entries when capacity is exceeded", () => {
    const cache = new ClientTranslationCache(16);
    for (let i = 0; i < 16; i += 1) {
      cache.set(`k${i}`, {
        translatedText: `t${i}`,
        skipped: false,
        fromCache: false,
      });
    }
    assert.equal(cache.size, 16);

    // Touch k0 so it becomes most recently used
    assert.equal(cache.get("k0")?.translatedText, "t0");

    // Insert k16 -> k1 (oldest untouched) should be evicted, k0 retained
    cache.set("k16", {
      translatedText: "t16",
      skipped: false,
      fromCache: false,
    });
    assert.equal(cache.size, 16);
    assert.equal(cache.has("k0"), true);
    assert.equal(cache.has("k1"), false);
    assert.equal(cache.has("k16"), true);

    cache.clear();
    assert.equal(cache.size, 0);
  });
});

describe("planIncrementalTranslation & assembleDisplayTranslation", () => {
  it("locks completed paragraphs and debounces growing active tail during streaming", () => {
    const cache = new ClientTranslationCache(32);
    const fp = computeProfileFingerprint(BASE_PROFILE);

    const text = "First paragraph is done.\n\nSecond paragraph is still growing";
    const plan1 = planIncrementalTranslation({
      rawText: text,
      phase: "streaming",
      profileFingerprint: fp,
      cache,
      lastRequestedActiveLength: 0,
      mode: "auto",
      manualRequested: false,
      streamWhileThinking: true,
    });

    assert.deepEqual(plan1.completed, ["First paragraph is done."]);
    assert.equal(plan1.active, "Second paragraph is still growing");
    assert.deepEqual(plan1.missingCompletedIndices, [0]);
    assert.equal(plan1.shouldTranslateActive, true);

    // Cache completed paragraph #0
    cache.set(plan1.completedKeys[0], {
      translatedText: "第一段已完成。",
      skipped: false,
      fromCache: false,
    });

    // Small active growth (< 24 chars) should NOT re-trigger tail request
    const plan2 = planIncrementalTranslation({
      rawText: `${text} a bit`,
      phase: "streaming",
      profileFingerprint: fp,
      cache,
      lastRequestedActiveLength: plan1.active.length,
      mode: "auto",
      manualRequested: false,
      streamWhileThinking: true,
    });

    assert.deepEqual(plan2.missingCompletedIndices, []);
    assert.equal(plan2.shouldTranslateActive, false);

    // Larger active growth (>= 24 chars) DOES re-trigger tail request
    const grownText = `${text} with much more detail added to cross threshold`;
    const plan3 = planIncrementalTranslation({
      rawText: grownText,
      phase: "streaming",
      profileFingerprint: fp,
      cache,
      lastRequestedActiveLength: plan1.active.length,
      mode: "auto",
      manualRequested: false,
      streamWhileThinking: true,
    });
    assert.equal(plan3.shouldTranslateActive, true);
  });

  it("respects manual mode and streamWhileThinking=false", () => {
    const cache = new ClientTranslationCache(32);
    const fp = computeProfileFingerprint(BASE_PROFILE);
    const text = "Para one.\n\nPara two";

    const manualIdle = planIncrementalTranslation({
      rawText: text,
      phase: "streaming",
      profileFingerprint: fp,
      cache,
      lastRequestedActiveLength: 0,
      mode: "manual",
      manualRequested: false,
      streamWhileThinking: true,
    });
    assert.deepEqual(manualIdle.missingCompletedIndices, []);
    assert.equal(manualIdle.shouldTranslateActive, false);

    const noStream = planIncrementalTranslation({
      rawText: text,
      phase: "streaming",
      profileFingerprint: fp,
      cache,
      lastRequestedActiveLength: 0,
      mode: "auto",
      manualRequested: false,
      streamWhileThinking: false,
    });
    assert.deepEqual(noStream.missingCompletedIndices, []);
    assert.equal(noStream.shouldTranslateActive, false);

    // Once phase reaches complete, all paragraphs are scheduled
    const onComplete = planIncrementalTranslation({
      rawText: text,
      phase: "complete",
      profileFingerprint: fp,
      cache,
      lastRequestedActiveLength: 0,
      mode: "auto",
      manualRequested: false,
      streamWhileThinking: false,
    });
    assert.deepEqual(onComplete.missingCompletedIndices, [0, 1]);
  });

  it("assembles locked paragraphs with fallback tail to avoid flicker during streaming and completion", () => {
    const cache = new ClientTranslationCache(32);
    const fp = computeProfileFingerprint(BASE_PROFILE);
    const k0 = buildParagraphCacheKey(fp, "Para 1");
    const k1 = buildParagraphCacheKey(fp, "Para 2");

    cache.set(k0, {
      translatedText: "第一段",
      skipped: false,
      fromCache: true,
    });

    // While new active tail request is pending (liveActiveText empty), keep fallback
    const duringTailRefresh = assembleDisplayTranslation({
      completedKeys: [k0],
      activeKey: k1,
      cache,
      liveCompletedByKey: new Map(),
      liveActiveText: "",
      activeFallbackText: "第二段（旧译文）",
    });
    assert.equal(duringTailRefresh.text, "第一段\n\n第二段（旧译文）");
    assert.equal(duringTailRefresh.hasAnyTranslation, true);
    assert.equal(duringTailRefresh.allFromCache, false);

    // When transitioning to complete before final paragraph finishes, preserve fallback
    const duringCompleteFinish = assembleDisplayTranslation({
      completedKeys: [k0, k1],
      activeKey: null,
      cache,
      liveCompletedByKey: new Map(),
      liveActiveText: "",
      activeFallbackText: "第二段（旧译文）",
    });
    assert.equal(duringCompleteFinish.text, "第一段\n\n第二段（旧译文）");

    // Once final paragraph completes and is cached, assemble cleanly
    cache.set(k1, {
      translatedText: "第二段完整译文",
      skipped: false,
      fromCache: true,
    });
    const completed = assembleDisplayTranslation({
      completedKeys: [k0, k1],
      activeKey: null,
      cache,
      liveCompletedByKey: new Map(),
      liveActiveText: "",
      activeFallbackText: "",
    });
    assert.equal(completed.text, "第一段\n\n第二段完整译文");
    assert.equal(completed.allFromCache, true);
    assert.equal(completed.allSkipped, false);
  });

  it("detects when all segments are skipped as same-language", () => {
    const cache = new ClientTranslationCache(32);
    const fp = computeProfileFingerprint(BASE_PROFILE);
    const k0 = buildParagraphCacheKey(fp, "已经是中文了");
    cache.set(k0, {
      translatedText: "已经是中文了",
      skipped: true,
      skipReason: "same_language",
      fromCache: false,
    });

    const assembled = assembleDisplayTranslation({
      completedKeys: [k0],
      activeKey: null,
      cache,
      liveCompletedByKey: new Map(),
      liveActiveText: "",
      activeFallbackText: "",
    });
    assert.equal(assembled.allSkipped, true);
    assert.equal(assembled.hasAnyTranslation, true);
  });

  it("builds trimmed context hints and formats stats helpers", () => {
    assert.equal(buildContextHint(["Alpha", "Beta"], 0), undefined);
    assert.equal(buildContextHint(["Alpha", "Beta"], 1), "Alpha");
    const longPara = "a".repeat(300);
    const hint = buildContextHint([longPara, "Next"], 1, 50);
    assert.equal(hint?.length, 50);

    assert.equal(
      shouldTriggerActiveTailTranslation({
        activeText: "   ",
        activeCached: false,
        lastRequestedLength: 0,
      }),
      false,
    );
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(2048), "2.0 KB");
    assert.equal(formatBytes(2 * 1024 * 1024), "2.0 MB");
    assert.equal(computeCacheHitRate(0, 0), null);
    assert.equal(computeCacheHitRate(3, 1), 75);
  });
});

describe("shared/text.ts paragraph splitting and preview", () => {
  it("keeps fenced code blocks with blank lines intact", () => {
    const raw = [
      "Checking implementation details:",
      "",
      "```ts",
      "const a = 1;",
      "",
      "const b = 2;",
      "```",
      "",
      "Conclusion follows.",
    ].join("\n");

    const split = splitReasoningParagraphs(raw);
    assert.equal(split.trailingBreak, false);
    assert.equal(split.paragraphs.length, 3);
    assert.equal(split.paragraphs[0], "Checking implementation details:");
    assert.ok(split.paragraphs[1].includes("const a = 1;\n\nconst b = 2;"));
    assert.equal(split.paragraphs[2], "Conclusion follows.");
  });

  it("partitions streaming vs complete paragraphs accurately including trailing blank lines", () => {
    const streamingMid = partitionStreamingParagraphs("First\n\nSecond", "streaming");
    assert.deepEqual(streamingMid.completed, ["First"]);
    assert.equal(streamingMid.active, "Second");

    const streamingEndedWithBreak = partitionStreamingParagraphs("First\n\nSecond\n\n", "streaming");
    assert.deepEqual(streamingEndedWithBreak.completed, ["First", "Second"]);
    assert.equal(streamingEndedWithBreak.active, null);

    const complete = partitionStreamingParagraphs("First\r\n\r\nSecond", "complete");
    assert.deepEqual(complete.completed, ["First", "Second"]);
    assert.equal(complete.active, null);
  });

  it("extracts concise single-line preview replacing fenced code blocks", () => {
    const text = "Analyzing error\n```js\nconsole.log('hi');\n```\nnext step";
    assert.equal(extractPreviewLine(text, 80), "Analyzing error [code] next step");
    assert.equal(extractPreviewLine("A very long reasoning sentence", 12), "A very long…");
    assert.equal(extractPreviewLine("   \n  "), "");
  });
});
