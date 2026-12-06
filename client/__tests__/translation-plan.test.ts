import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  collapseStrayParagraphBreaks,
  extractPreviewLine,
  normalizeReasoningMarkdown,
  partitionStreamingParagraphs,
  reasoningFoldKey,
  splitReasoningParagraphs,
} from "../../shared/text.ts";
import {
  assembleDisplayTranslation,
  buildContextHint,
  buildParagraphCacheKey,
  chunkCacheLookupItems,
  ClientTranslationCache,
  computeCacheHitRate,
  computeClientAutoRetryDelay,
  computeLiveTailDebounceDelay,
  computeProfileFingerprint,
  DEFAULT_MIN_ACTIVE_DELTA,
  formatBytes,
  isEndpointKeyless,
  MAX_CLIENT_AUTO_RETRIES,
  MAX_SERVER_TEXT_CHARS,
  normalizeWholeTextParagraphBreaks,
  planIncrementalTranslation,
  resolveApiKeyEnvVarForEndpointChange,
  resolveCredentialKeyRequired,
  resolveEffectiveStreamStyle,
  selectParagraphsToDispatch,
  shouldAllowUpstreamTranslation,
  shouldTriggerActiveTailTranslation,
  shouldUseWholeTextPath,
  splitOversizedParagraphs,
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

    // URL pathname case must remain significant while host/scheme are normalized
    assert.equal(
      computeProfileFingerprint({ ...BASE_PROFILE, baseUrl: "HTTPS://API.OPENAI.COM/v1/" }),
      base,
    );
    assert.notEqual(
      computeProfileFingerprint({ ...BASE_PROFILE, baseUrl: "https://api.openai.com/V1" }),
      base,
    );

    // Context hints affect keys for general LLM providers, but not Hunyuan-MT / Google Free
    const keyWithCtxA = buildParagraphCacheKey(base, "Next step", "Previous A", true);
    const keyWithCtxB = buildParagraphCacheKey(base, "Next step", "Previous B", true);
    assert.notEqual(keyWithCtxA, keyWithCtxB);

    const keyIgnoredCtxA = buildParagraphCacheKey(base, "Next step", "Previous A", false);
    const keyIgnoredCtxB = buildParagraphCacheKey(base, "Next step", "Previous B", false);
    assert.equal(keyIgnoredCtxA, keyIgnoredCtxB);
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

describe("resolveEffectiveStreamStyle & streamStyle planning modes", () => {
  it("resolves effective stream style with backward compatibility for streamWhileThinking", () => {
    assert.equal(
      resolveEffectiveStreamStyle({ streamStyle: "paragraph", streamWhileThinking: true }),
      "paragraph",
    );
    assert.equal(
      resolveEffectiveStreamStyle({ streamStyle: "live", streamWhileThinking: true }),
      "live",
    );
    assert.equal(
      resolveEffectiveStreamStyle({ streamStyle: "live", streamWhileThinking: false }),
      "complete",
    );
    assert.equal(
      resolveEffectiveStreamStyle({ streamStyle: "paragraph", streamWhileThinking: false }),
      "complete",
    );
    assert.equal(
      resolveEffectiveStreamStyle({ streamStyle: "complete", streamWhileThinking: true }),
      "complete",
    );
  });

  it("paragraph mode (default) translates only settled paragraphs and never active tails", () => {
    const cache = new ClientTranslationCache(32);
    const fp = computeProfileFingerprint(BASE_PROFILE);
    const text = `First settled paragraph.\n\nActive unfinished tail ${"x".repeat(200)}`;

    const plan = planIncrementalTranslation({
      rawText: text,
      phase: "streaming",
      profileFingerprint: fp,
      cache,
      lastRequestedActiveLength: 0,
      mode: "auto",
      manualRequested: false,
      streamWhileThinking: true,
      streamStyle: "paragraph",
      isExpanded: true,
    });

    assert.deepEqual(plan.completed, ["First settled paragraph."]);
    assert.deepEqual(plan.missingCompletedIndices, [0]);
    assert.equal(plan.shouldTranslateActive, false);
  });

  it("complete mode skips all upstream translation while streaming and translates once complete", () => {
    const cache = new ClientTranslationCache(32);
    const fp = computeProfileFingerprint(BASE_PROFILE);
    const text = "First settled paragraph.\n\nSecond paragraph";

    const streamingPlan = planIncrementalTranslation({
      rawText: text,
      phase: "streaming",
      profileFingerprint: fp,
      cache,
      lastRequestedActiveLength: 0,
      mode: "auto",
      manualRequested: false,
      streamWhileThinking: true,
      streamStyle: "complete",
      isExpanded: true,
    });

    assert.deepEqual(streamingPlan.missingCompletedIndices, []);
    assert.equal(streamingPlan.shouldTranslateActive, false);

    const completePlan = planIncrementalTranslation({
      rawText: text,
      phase: "complete",
      profileFingerprint: fp,
      cache,
      lastRequestedActiveLength: 0,
      mode: "auto",
      manualRequested: false,
      streamWhileThinking: true,
      streamStyle: "complete",
      isExpanded: true,
    });

    assert.deepEqual(completePlan.missingCompletedIndices, [0, 1]);
    assert.equal(completePlan.shouldTranslateActive, false);
  });
});

describe("planIncrementalTranslation & assembleDisplayTranslation", () => {
  it("locks completed paragraphs and debounces growing active tail with 80-char threshold in live mode", () => {
    assert.equal(DEFAULT_MIN_ACTIVE_DELTA, 80);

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
      streamStyle: "live",
      isExpanded: true,
      translateCollapsed: false,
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

    // Small active growth (< 80 chars) should NOT re-trigger tail request
    const plan2 = planIncrementalTranslation({
      rawText: `${text} with a short addition of forty characters here`,
      phase: "streaming",
      profileFingerprint: fp,
      cache,
      lastRequestedActiveLength: plan1.active.length,
      mode: "auto",
      manualRequested: false,
      streamWhileThinking: true,
      streamStyle: "live",
      isExpanded: true,
      translateCollapsed: false,
    });

    assert.deepEqual(plan2.missingCompletedIndices, []);
    assert.equal(plan2.shouldTranslateActive, false);

    // Larger active growth (>= 80 chars) DOES re-trigger tail request
    const grownText = `${text} ${"a".repeat(85)}`;
    const plan3 = planIncrementalTranslation({
      rawText: grownText,
      phase: "streaming",
      profileFingerprint: fp,
      cache,
      lastRequestedActiveLength: plan1.active.length,
      mode: "auto",
      manualRequested: false,
      streamWhileThinking: true,
      streamStyle: "live",
      isExpanded: true,
      translateCollapsed: false,
    });
    assert.equal(plan3.shouldTranslateActive, true);
  });

  it("forbids upstream translation when collapsed and translateCollapsed is false", () => {
    assert.equal(
      shouldAllowUpstreamTranslation({
        mode: "auto",
        manualRequested: false,
        isExpanded: false,
        translateCollapsed: false,
      }),
      false,
    );
    assert.equal(
      shouldAllowUpstreamTranslation({
        mode: "auto",
        manualRequested: true,
        isExpanded: false,
        translateCollapsed: false,
      }),
      false,
    );
    assert.equal(
      shouldAllowUpstreamTranslation({
        mode: "auto",
        manualRequested: false,
        isExpanded: false,
        translateCollapsed: true,
      }),
      true,
    );
    assert.equal(
      shouldAllowUpstreamTranslation({
        mode: "auto",
        manualRequested: false,
        isExpanded: true,
        translateCollapsed: false,
      }),
      true,
    );

    const cache = new ClientTranslationCache(32);
    const fp = computeProfileFingerprint(BASE_PROFILE);
    const collapsedPlan = planIncrementalTranslation({
      rawText: "Para one.\n\nPara two",
      phase: "streaming",
      profileFingerprint: fp,
      cache,
      lastRequestedActiveLength: 0,
      mode: "auto",
      manualRequested: false,
      streamWhileThinking: true,
      isExpanded: false,
      translateCollapsed: false,
    });
    assert.deepEqual(collapsedPlan.missingCompletedIndices, []);
    assert.equal(collapsedPlan.shouldTranslateActive, false);
  });

  it("prevents cross-paragraph duplication when liveActiveParagraphIndex does not match active slot", () => {
    const cache = new ClientTranslationCache(32);
    const fp = computeProfileFingerprint(BASE_PROFILE);
    const k0 = buildParagraphCacheKey(fp, "Para 1");
    const k1 = buildParagraphCacheKey(fp, "Para 2");

    cache.set(k0, {
      translatedText: "第一段译文",
      skipped: false,
      fromCache: false,
    });

    // Stale liveActiveText still belongs to paragraph index 0, while active slot is now index 1!
    const assembled = assembleDisplayTranslation({
      completedKeys: [k0],
      activeKey: k1,
      cache,
      liveCompletedByKey: new Map(),
      liveActiveText: "第一段译文",
      activeFallbackText: "第一段译文",
      liveActiveParagraphIndex: 0,
    });

    assert.equal(assembled.text, "第一段译文");
    assert.equal(assembled.hasAnyTranslation, true);
  });

  it("keeps display text monotonic and non-shrinking during active tail refresh", () => {
    const cache = new ClientTranslationCache(32);
    const fp = computeProfileFingerprint(BASE_PROFILE);
    const k0 = buildParagraphCacheKey(fp, "Para 1");
    const k1 = buildParagraphCacheKey(fp, "Para 2 growing");

    cache.set(k0, {
      translatedText: "第一段",
      skipped: false,
      fromCache: true,
    });

    const fallback = "第二段较长的旧译文内容，避免高度塌陷";

    // New streaming text is shorter than fallback -> MUST keep showing fallback
    const shorterLive = assembleDisplayTranslation({
      completedKeys: [k0],
      activeKey: k1,
      cache,
      liveCompletedByKey: new Map(),
      liveActiveText: "第二段",
      activeFallbackText: fallback,
      liveActiveParagraphIndex: 1,
    });
    assert.equal(shorterLive.text, `第一段\n\n${fallback}`);

    // Once new streaming text reaches or exceeds fallback length -> switch cleanly to new live text
    const longerLiveText = "第二段较长的旧译文内容，避免高度塌陷，并且现在已经补充了更多细节";
    const longerLive = assembleDisplayTranslation({
      completedKeys: [k0],
      activeKey: k1,
      cache,
      liveCompletedByKey: new Map(),
      liveActiveText: longerLiveText,
      activeFallbackText: fallback,
      liveActiveParagraphIndex: 1,
    });
    assert.equal(longerLive.text, `第一段\n\n${longerLiveText}`);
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
      isExpanded: true,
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
      isExpanded: true,
    });
    assert.deepEqual(noStream.missingCompletedIndices, []);
    assert.equal(noStream.shouldTranslateActive, false);

    // Once phase reaches complete while expanded, all paragraphs are scheduled
    const onComplete = planIncrementalTranslation({
      rawText: text,
      phase: "complete",
      profileFingerprint: fp,
      cache,
      lastRequestedActiveLength: 0,
      mode: "auto",
      manualRequested: false,
      streamWhileThinking: false,
      isExpanded: true,
    });
    assert.deepEqual(onComplete.missingCompletedIndices, [0, 1]);
  });

  it("reuses tail fallback only when completing the matching final paragraph", () => {
    const cache = new ClientTranslationCache(32);
    const fp = computeProfileFingerprint(BASE_PROFILE);
    const k0 = buildParagraphCacheKey(fp, "Para 1");
    const k1 = buildParagraphCacheKey(fp, "Para 2");

    cache.set(k0, {
      translatedText: "第一段",
      skipped: false,
      fromCache: true,
    });

    const duringCompleteFinish = assembleDisplayTranslation({
      completedKeys: [k0, k1],
      activeKey: null,
      cache,
      liveCompletedByKey: new Map(),
      liveActiveText: "",
      activeFallbackText: "第二段（旧译文）",
      liveActiveParagraphIndex: 1,
    });
    assert.equal(duringCompleteFinish.text, "第一段\n\n第二段（旧译文）");

    // Wrong index fallback is ignored
    const mismatchedComplete = assembleDisplayTranslation({
      completedKeys: [k0, k1],
      activeKey: null,
      cache,
      liveCompletedByKey: new Map(),
      liveActiveText: "",
      activeFallbackText: "第一段旧残留",
      liveActiveParagraphIndex: 0,
    });
    assert.equal(mismatchedComplete.text, "第一段");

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
      liveActiveParagraphIndex: null,
    });
    assert.equal(completed.text, "第一段\n\n第二段完整译文");
    assert.equal(completed.allFromCache, true);
    assert.equal(completed.allSkipped, false);
  });

  it("preserves exact 21-step 1:1 alignment even when a translated paragraph contains stray blank lines", () => {
    const cache = new ClientTranslationCache(64);
    const fp = computeProfileFingerprint(BASE_PROFILE);
    const completedKeys: string[] = [];

    for (let i = 0; i < 21; i += 1) {
      const key = buildParagraphCacheKey(fp, `Step ${i + 1}`);
      completedKeys.push(key);
      const translatedText =
        i === 4
          ? "**第五步检查**\n- 检查配置\n- 核对日志\n\n因此需要继续排查。"
          : `**第 ${i + 1} 步**\n完成该步骤分析。`;
      cache.set(key, {
        translatedText,
        skipped: false,
        fromCache: false,
      });
    }

    const assembled = assembleDisplayTranslation({
      completedKeys,
      activeKey: null,
      cache,
      liveCompletedByKey: new Map(),
      liveActiveText: "",
      activeFallbackText: "",
      liveActiveParagraphIndex: null,
    });

    const split = splitReasoningParagraphs(assembled.text);
    assert.equal(split.paragraphs.length, 21);
    assert.ok(split.paragraphs[4].includes("**第五步检查**"));
    assert.ok(split.paragraphs[4].includes("因此需要继续排查。"));
  });

  it("falls back in-place to source paragraphs for in-flight, failed, queued, and live tail slots (1:1 alignment)", () => {
    const cache = new ClientTranslationCache(32);
    const fp = computeProfileFingerprint(BASE_PROFILE);
    const completed = ["Para 0", "Para 1"];
    const k0 = buildParagraphCacheKey(fp, "Para 0");
    const k1 = buildParagraphCacheKey(fp, "Para 1", "Para 0");
    const kActive = buildParagraphCacheKey(fp, "Para 2 active", "Para 1");

    // k1 returns before k0 while k0 is still in flight -> slot 0 falls back in-place to "Para 0",
    // keeping total paragraph count 1:1 and Vivid step indices aligned!
    cache.set(k1, {
      translatedText: "第二段译文",
      skipped: false,
      fromCache: false,
    });
    const inFlight = new Set([k0]);

    const whileK0InFlight = assembleDisplayTranslation({
      completed,
      active: "Para 2 active",
      completedKeys: [k0, k1],
      activeKey: kActive,
      cache,
      liveCompletedByKey: new Map(),
      liveActiveText: "第三段实时译文",
      activeFallbackText: "",
      liveActiveParagraphIndex: 2,
      inFlightCompletedKeys: inFlight,
    });
    assert.equal(whileK0InFlight.text, "Para 0\n\n第二段译文\n\n第三段实时译文");
    assert.equal(whileK0InFlight.hasAnyTranslation, true);
    assert.equal(whileK0InFlight.allFromCache, false);
    assert.equal(whileK0InFlight.allSkipped, false);

    // Once k0 finishes, output has both translated segments in order
    inFlight.delete(k0);
    cache.set(k0, {
      translatedText: "第一段译文",
      skipped: false,
      fromCache: false,
    });

    const afterK0Done = assembleDisplayTranslation({
      completed,
      active: null,
      completedKeys: [k0, k1],
      activeKey: null,
      cache,
      liveCompletedByKey: new Map(),
      liveActiveText: "",
      activeFallbackText: "",
      liveActiveParagraphIndex: null,
      inFlightCompletedKeys: inFlight,
    });
    assert.equal(afterK0Done.text, "第一段译文\n\n第二段译文");
    assert.equal(afterK0Done.hasAnyTranslation, true);

    // If k0 failed, k0 falls back in-place to original source text so zero content is lost
    cache.delete(k0);
    const afterK0Failed = assembleDisplayTranslation({
      completed,
      active: null,
      completedKeys: [k0, k1],
      activeKey: null,
      cache,
      liveCompletedByKey: new Map(),
      liveActiveText: "",
      activeFallbackText: "",
      liveActiveParagraphIndex: null,
      inFlightCompletedKeys: inFlight,
    });
    assert.equal(afterK0Failed.text, "Para 0\n\n第二段译文");
    assert.equal(afterK0Failed.hasAnyTranslation, true);

    // Paragraph mode streaming: settled paragraph #0 translated + active tail stays visible in-place
    cache.set(k0, {
      translatedText: "第一段译文",
      skipped: false,
      fromCache: true,
    });
    const paragraphModeTail = assembleDisplayTranslation({
      completed: ["Para 0"],
      active: "Still typing paragraph 1...",
      completedKeys: [k0],
      activeKey: buildParagraphCacheKey(fp, "Still typing paragraph 1...", "Para 0"),
      cache,
      liveCompletedByKey: new Map(),
      liveActiveText: "",
      activeFallbackText: "",
      liveActiveParagraphIndex: null,
    });
    assert.equal(paragraphModeTail.text, "第一段译文\n\nStill typing paragraph 1...");
    assert.equal(paragraphModeTail.allFromCache, false);
    assert.equal(paragraphModeTail.allSkipped, false);

    // 15-paragraph reasoning with only paragraph 0 translated keeps all 15 paragraphs (no 15->1 height collapse)
    const fifteen = Array.from({ length: 15 }, (_, idx) => `Step ${idx + 1} source`);
    const fifteenKeys = fifteen.map((p, idx) =>
      buildParagraphCacheKey(fp, p, buildContextHint(fifteen, idx)),
    );
    const cache15 = new ClientTranslationCache(32);
    cache15.set(fifteenKeys[0], {
      translatedText: "第 1 步译文",
      skipped: false,
      fromCache: false,
    });
    const assembled15 = assembleDisplayTranslation({
      completed: fifteen,
      active: null,
      completedKeys: fifteenKeys,
      activeKey: null,
      cache: cache15,
      liveCompletedByKey: new Map(),
      liveActiveText: "",
      activeFallbackText: "",
    });
    const split15 = splitReasoningParagraphs(assembled15.text);
    assert.equal(split15.paragraphs.length, 15);
    assert.equal(split15.paragraphs[0], "第 1 步译文");
    assert.equal(split15.paragraphs[14], "Step 15 source");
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
      liveActiveParagraphIndex: null,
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

describe("shared/text.ts Markdown normalization, fold keys, splitting, and preview", () => {
  it("collapses stray blank lines outside code fences while keeping fenced code blocks and bold titles intact", () => {
    const raw = [
      "**分析构建日志**",
      "- 第一项检查",
      "- 第二项检查",
      "",
      "```ts",
      "const x = 1;",
      "",
      "const y = 2;",
      "```",
      "",
      "综上可以确定根因。",
    ].join("\n");

    const collapsed = collapseStrayParagraphBreaks(raw);
    assert.equal(splitReasoningParagraphs(collapsed).paragraphs.length, 1);
    assert.ok(collapsed.includes("**分析构建日志**"));
    assert.ok(collapsed.includes("const x = 1;\n\nconst y = 2;"));
    assert.ok(collapsed.includes("- 第二项检查\n```ts"));
    assert.ok(collapsed.includes("```\n综上可以确定根因。"));
    assert.equal(collapseStrayParagraphBreaks("   \n\n  "), "");
  });

  it("repairs CommonMark CJK bold punctuation boundaries while preserving code fences", () => {
    const input = [
      "**检查状态（第一步）**接下来阅读代码。",
      "```md",
      "**不要修改（代码块内）**保持原样",
      "```",
    ].join("\n");

    const normalized = normalizeReasoningMarkdown(input);
    assert.ok(normalized.includes("**检查状态（第一步）** 接下来阅读代码。"));
    assert.ok(normalized.includes("**不要修改（代码块内）**保持原样"));
  });

  it("produces deterministic reasoningFoldKey values matching vivid-activity format", () => {
    const text = "Analyzing build failure in client/thinking-card.tsx";
    const key1 = reasoningFoldKey(text);
    const key2 = reasoningFoldKey(text);
    assert.equal(key1, key2);
    assert.match(key1, /^r:[0-9a-z]+:[0-9a-z]+$/);
    assert.notEqual(key1, reasoningFoldKey(`${text}!`));

    // Very long text (> 64 KiB) hashes stably via head+tail sampling
    const hugeA = `${"a".repeat(40_000)}MIDDLE_A${"b".repeat(40_000)}`;
    const hugeB = `${"a".repeat(40_000)}MIDDLE_A${"b".repeat(40_000)}`;
    assert.equal(reasoningFoldKey(hugeA), reasoningFoldKey(hugeB));
  });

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

  it("strips Markdown formatting from collapsed preview lines", () => {
    const mdText = "**Checking `config.ts`**\n- Verify **build** step\n```js\nconsole.log(1);\n```";
    const preview = extractPreviewLine(mdText, 120);
    assert.equal(preview.includes("**"), false);
    assert.equal(preview.includes("`"), false);
    assert.ok(preview.includes("Checking config.ts"));
    assert.ok(preview.includes("Verify build step"));
    assert.ok(preview.includes("[code]"));

    assert.equal(extractPreviewLine("A very long reasoning sentence", 12), "A very long…");
    assert.equal(extractPreviewLine(""), "");
    assert.equal(extractPreviewLine("   "), "");
  });
});

describe("endpoint credential isolation helpers", () => {
  it("clears stale preset envVar when editing Base URL to a custom endpoint", () => {
    assert.equal(
      resolveApiKeyEnvVarForEndpointChange({
        currentEnvVar: "OPENAI_API_KEY",
        nextProvider: "openai-compatible",
        nextBaseUrl: "https://custom-proxy.example.com/v1",
        fillPresetDefault: false,
      }),
      "",
    );

    // Same canonical endpoint (even with /chat/completions suffix) keeps OPENAI_API_KEY
    assert.equal(
      resolveApiKeyEnvVarForEndpointChange({
        currentEnvVar: "OPENAI_API_KEY",
        nextProvider: "openai-compatible",
        nextBaseUrl: "https://api.openai.com/v1/chat/completions",
        fillPresetDefault: false,
      }),
      "OPENAI_API_KEY",
    );

    // Custom user-supplied env var name is preserved when editing custom URL
    assert.equal(
      resolveApiKeyEnvVarForEndpointChange({
        currentEnvVar: "MY_CUSTOM_PROXY_KEY",
        nextProvider: "openai-compatible",
        nextBaseUrl: "https://another-proxy.example.com/v1",
        fillPresetDefault: false,
      }),
      "MY_CUSTOM_PROXY_KEY",
    );
  });

  it("updates preset default envVar when switching providers and clears for google-free", () => {
    assert.equal(
      resolveApiKeyEnvVarForEndpointChange({
        currentEnvVar: "OPENAI_API_KEY",
        nextProvider: "anthropic",
        nextBaseUrl: "https://api.anthropic.com",
        fillPresetDefault: true,
      }),
      "ANTHROPIC_API_KEY",
    );

    assert.equal(
      resolveApiKeyEnvVarForEndpointChange({
        currentEnvVar: "OPENAI_API_KEY",
        nextProvider: "google-free",
        nextBaseUrl: "https://translate.googleapis.com",
        fillPresetDefault: true,
      }),
      "",
    );

    // Switching to Anthropic with a non-default custom URL clears stale OPENAI_API_KEY
    assert.equal(
      resolveApiKeyEnvVarForEndpointChange({
        currentEnvVar: "OPENAI_API_KEY",
        nextProvider: "anthropic",
        nextBaseUrl: "https://custom-anthropic.example.com",
        fillPresetDefault: true,
      }),
      "",
    );
  });

  it("matches server keyless rules strictly (only google-free or local openai-compatible)", () => {
    assert.equal(isEndpointKeyless("google-free", "https://translate.googleapis.com"), true);
    assert.equal(isEndpointKeyless("openai-compatible", "http://127.0.0.1:11434/v1"), true);
    assert.equal(isEndpointKeyless("openai-compatible", "https://api.openai.com/v1"), false);
    assert.equal(isEndpointKeyless("anthropic", "http://127.0.0.1:8080"), false);
    assert.equal(isEndpointKeyless("gemini", "http://localhost:8080"), false);
  });
});

describe("progressive long-form scheduling helpers", () => {
  it("shouldUseWholeTextPath routes multi-paragraph completed reasoning to progressive path unless legacy whole cache hits", () => {
    // Multi-paragraph completed without whole cache hit -> progressive paragraph path (false)
    assert.equal(
      shouldUseWholeTextPath({
        phase: "complete",
        trimmedText: "Step 1\n\nStep 2\n\nStep 3",
        paragraphCount: 3,
        hasWholeCacheHit: false,
        hasIncrementalHistory: false,
      }),
      false,
    );

    // Multi-paragraph completed WITH whole cache hit -> instant whole-text path (true)
    assert.equal(
      shouldUseWholeTextPath({
        phase: "complete",
        trimmedText: "Step 1\n\nStep 2\n\nStep 3",
        paragraphCount: 3,
        hasWholeCacheHit: true,
        hasIncrementalHistory: false,
      }),
      true,
    );

    // Single-paragraph completed without incremental history -> whole-text path (true)
    assert.equal(
      shouldUseWholeTextPath({
        phase: "complete",
        trimmedText: "Only one paragraph.",
        paragraphCount: 1,
        hasWholeCacheHit: false,
        hasIncrementalHistory: false,
      }),
      true,
    );

    // Single-paragraph completed with active incremental history and no whole hit -> keep incremental path (false)
    assert.equal(
      shouldUseWholeTextPath({
        phase: "complete",
        trimmedText: "Only one paragraph.",
        paragraphCount: 1,
        hasWholeCacheHit: false,
        hasIncrementalHistory: true,
      }),
      false,
    );

    // Streaming always uses incremental path (false), even with 1 paragraph or cache hit
    assert.equal(
      shouldUseWholeTextPath({
        phase: "streaming",
        trimmedText: "Streaming paragraph",
        paragraphCount: 1,
        hasWholeCacheHit: true,
        hasIncrementalHistory: false,
      }),
      false,
    );

    // Empty text always returns false
    assert.equal(
      shouldUseWholeTextPath({
        phase: "complete",
        trimmedText: "",
        paragraphCount: 0,
        hasWholeCacheHit: true,
        hasIncrementalHistory: false,
      }),
      false,
    );
  });

  it("selectParagraphsToDispatch enforces sliding concurrency window and skips failed keys on 4-paragraph reasoning", () => {
    const keys = ["k0", "k1", "k2", "k3"];
    const inFlight = new Set<string>();
    const failed = new Set<string>();

    // First wave dispatches [0, 1, 2] in ascending order even when input is unsorted
    const wave1 = selectParagraphsToDispatch({
      missingIndices: [3, 1, 0, 2],
      completedKeys: keys,
      inFlightKeys: inFlight,
      failedKeys: failed,
      maxInFlight: 3,
    });
    assert.deepEqual(wave1, [0, 1, 2]);
    for (const idx of wave1) inFlight.add(keys[idx]);

    // Window full -> dispatches nothing
    assert.deepEqual(
      selectParagraphsToDispatch({
        missingIndices: [0, 1, 2, 3],
        completedKeys: keys,
        inFlightKeys: inFlight,
        failedKeys: failed,
        maxInFlight: 3,
      }),
      [],
    );

    // Paragraph 0 completes -> slot opens, dispatches only [3]
    inFlight.delete("k0");
    const wave2 = selectParagraphsToDispatch({
      missingIndices: [1, 2, 3],
      completedKeys: keys,
      inFlightKeys: inFlight,
      failedKeys: failed,
      maxInFlight: 3,
    });
    assert.deepEqual(wave2, [3]);
    inFlight.add("k3");

    // Paragraph 1 fails, paragraphs 2 & 3 finish -> failed key skipped, returns []
    inFlight.delete("k1");
    failed.add("k1");
    inFlight.delete("k2");
    inFlight.delete("k3");
    assert.deepEqual(
      selectParagraphsToDispatch({
        missingIndices: [1],
        completedKeys: keys,
        inFlightKeys: inFlight,
        failedKeys: failed,
        maxInFlight: 3,
      }),
      [],
    );
  });

  it("selectParagraphsToDispatch drains a 20-paragraph reasoning block smoothly at concurrency 3 without stalling on failures", () => {
    const total = 20;
    const keys = Array.from({ length: total }, (_, i) => `k${i}`);
    const cached = new Set<string>();
    const inFlight = new Set<string>();
    const failed = new Set<string>();
    const dispatchedOrder: number[] = [];

    const missing = () =>
      keys.map((key, index) => (cached.has(key) ? -1 : index)).filter((index) => index >= 0);

    // First round dispatches [0, 1, 2]
    const firstBatch = selectParagraphsToDispatch({
      missingIndices: missing(),
      completedKeys: keys,
      inFlightKeys: inFlight,
      failedKeys: failed,
      maxInFlight: 3,
    });
    assert.deepEqual(firstBatch, [0, 1, 2]);
    for (const idx of firstBatch) {
      inFlight.add(keys[idx]);
      dispatchedOrder.push(idx);
    }

    // Mark paragraph 5 pre-failed to ensure the scheduler skips over failed segments cleanly
    failed.add(keys[5]);

    // Drain one completion at a time until nothing remains
    while (inFlight.size > 0) {
      assert.ok(inFlight.size <= 3, "in-flight count must never exceed maxInFlight=3");
      const finishedKey = inFlight.values().next().value;
      assert.ok(finishedKey !== undefined);
      inFlight.delete(finishedKey);
      if (finishedKey === keys[10]) {
        // Simulate mid-flight failure on paragraph 10
        failed.add(finishedKey);
      } else {
        cached.add(finishedKey);
      }

      const nextBatch = selectParagraphsToDispatch({
        missingIndices: missing(),
        completedKeys: keys,
        inFlightKeys: inFlight,
        failedKeys: failed,
        maxInFlight: 3,
      });
      assert.ok(nextBatch.length <= 1, "one freed slot should dispatch at most one replacement");
      for (const idx of nextBatch) {
        inFlight.add(keys[idx]);
        dispatchedOrder.push(idx);
      }
    }

    // Every non-pre-failed paragraph was dispatched in strict ascending order, and final dispatch is []
    const expectedOrder = Array.from({ length: total }, (_, i) => i).filter((i) => i !== 5);
    assert.deepEqual(dispatchedOrder, expectedOrder);
    assert.deepEqual(
      selectParagraphsToDispatch({
        missingIndices: missing(),
        completedKeys: keys,
        inFlightKeys: inFlight,
        failedKeys: failed,
        maxInFlight: 3,
      }),
      [],
    );
  });

  it("chunkCacheLookupItems slices 0, 64, 65, and 130 items within the 64-item RPC limit", () => {
    assert.deepEqual(chunkCacheLookupItems([]), []);

    const items64 = Array.from({ length: 64 }, (_, i) => i);
    const chunks64 = chunkCacheLookupItems(items64);
    assert.equal(chunks64.length, 1);
    assert.equal(chunks64[0].length, 64);
    assert.deepEqual(chunks64[0], items64);

    const items65 = Array.from({ length: 65 }, (_, i) => i);
    const chunks65 = chunkCacheLookupItems(items65);
    assert.deepEqual(
      chunks65.map((chunk) => chunk.length),
      [64, 1],
    );
    assert.equal(chunks65[1][0], 64);

    const items130 = Array.from({ length: 130 }, (_, i) => i);
    const chunks130 = chunkCacheLookupItems(items130);
    assert.deepEqual(
      chunks130.map((chunk) => chunk.length),
      [64, 64, 2],
    );
    assert.equal(chunks130.flat().length, 130);
    assert.deepEqual(chunks130.flat(), items130);
  });

  it("enforces live max-wait cap, splits >100k segments safely, normalizes whole-text hits, and resolves authoritative keyRequired", () => {
    // Live debounce max-wait cap = max(debounceMs * 2, 2500)
    assert.equal(
      computeLiveTailDebounceDelay({ debounceMs: 1000, nowMs: 1000, firstDirtyAtMs: 1000 }),
      1000,
    );
    assert.equal(
      computeLiveTailDebounceDelay({ debounceMs: 1000, nowMs: 3200, firstDirtyAtMs: 1000 }),
      300,
    );
    assert.equal(
      computeLiveTailDebounceDelay({ debounceMs: 1000, nowMs: 3600, firstDirtyAtMs: 1000 }),
      0,
    );

    // Oversized paragraph (>100k chars) splits along line boundaries into <=90k chunks while keeping fenced code intact
    const proseLines = Array.from({ length: 1200 }, (_, i) => `Line ${i}: ${"a".repeat(90)}`);
    const oversized = [
      ...proseLines.slice(0, 600),
      "```ts",
      "const keepIntact = true;",
      "```",
      ...proseLines.slice(600),
    ].join("\n");
    assert.ok(oversized.length > MAX_SERVER_TEXT_CHARS);
    const split = splitOversizedParagraphs([oversized]);
    assert.ok(split.length >= 2);
    for (const chunk of split) {
      assert.ok(chunk.length <= 90_000);
    }
    assert.ok(split.some((chunk) => chunk.includes("```ts\nconst keepIntact = true;\n```")));

    // Oversized single paragraph never routes to whole-text path
    assert.equal(
      shouldUseWholeTextPath({
        phase: "complete",
        trimmedText: oversized,
        paragraphCount: 1,
        hasWholeCacheHit: false,
        hasIncrementalHistory: false,
      }),
      false,
    );

    // Whole-text normalization preserves single-paragraph 1:1 integrity and collapses extra multi-paragraph gaps
    assert.equal(
      normalizeWholeTextParagraphBreaks("第一行\n\n第二行", 1),
      "第一行\n第二行",
    );
    assert.equal(
      normalizeWholeTextParagraphBreaks("段落一\n\n\n\n段落二\n\n```ts\na\n\n\nb\n```", 2),
      "段落一\n\n段落二\n\n```ts\na\n\n\nb\n```",
    );

    // Server keyRequired takes precedence over local fallback
    assert.equal(
      resolveCredentialKeyRequired({
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:11434/v1",
        keyRequiredFromServer: true,
      }),
      true,
    );
    assert.equal(
      resolveCredentialKeyRequired({
        provider: "anthropic",
        baseUrl: "http://127.0.0.1:8080",
        keyRequiredFromServer: undefined,
      }),
      true,
    );
    assert.equal(
      resolveCredentialKeyRequired({
        provider: "openai-compatible",
        baseUrl: "http://localhost.evil.com/v1",
        keyRequiredFromServer: undefined,
      }),
      true,
    );
    assert.equal(
      resolveCredentialKeyRequired({
        provider: "openai-compatible",
        baseUrl: "https://[::1]:11434/v1",
        keyRequiredFromServer: undefined,
      }),
      false,
    );
  });
});

describe("computeClientAutoRetryDelay", () => {
  it("returns null for non-retryable and permanent error codes regardless of retryable flag", () => {
    assert.equal(MAX_CLIENT_AUTO_RETRIES, 2);

    // Non-retryable flag always suppresses auto-retry
    assert.equal(
      computeClientAutoRetryDelay({ attempt: 0, code: "network_error", retryable: false }),
      null,
    );
    assert.equal(
      computeClientAutoRetryDelay({ attempt: 0, code: "rate_limited", retryable: false }),
      null,
    );
    assert.equal(
      computeClientAutoRetryDelay({ attempt: 0, code: "upstream_error", retryable: false }),
      null,
    );
    assert.equal(
      computeClientAutoRetryDelay({ attempt: 0, code: "timeout", retryable: false }),
      null,
    );

    // Permanent / non-auto-retryable codes return null even if retryable is true
    for (const code of [
      "not_configured",
      "auth_failed",
      "invalid_request",
      "disabled",
      "aborted",
    ] as const) {
      assert.equal(
        computeClientAutoRetryDelay({ attempt: 0, code, retryable: true }),
        null,
        `expected null for permanent error code ${code}`,
      );
    }
  });

  it("computes bounded backoff delays for transient errors and longer backoff for rate_limited", () => {
    for (const code of ["network_error", "timeout", "upstream_error"] as const) {
      assert.equal(computeClientAutoRetryDelay({ attempt: 0, code, retryable: true }), 600);
      assert.equal(computeClientAutoRetryDelay({ attempt: 1, code, retryable: true }), 1800);
      assert.equal(computeClientAutoRetryDelay({ attempt: 2, code, retryable: true }), null);
      assert.equal(computeClientAutoRetryDelay({ attempt: 3, code, retryable: true }), null);
    }

    assert.equal(
      computeClientAutoRetryDelay({ attempt: 0, code: "rate_limited", retryable: true }),
      1500,
    );
    assert.equal(
      computeClientAutoRetryDelay({ attempt: 1, code: "rate_limited", retryable: true }),
      3500,
    );
    assert.equal(
      computeClientAutoRetryDelay({ attempt: 2, code: "rate_limited", retryable: true }),
      null,
    );
    assert.equal(
      computeClientAutoRetryDelay({ attempt: -1, code: "network_error", retryable: true }),
      null,
    );
  });
});
