import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { TranslationStreamEvent } from "../../shared/contracts.ts";
import { DEFAULT_TRANSLATION_SETTINGS, type TranslationSettingsValues } from "../../shared/settings.ts";
import { TranslationCache } from "../cache.ts";
import { CredentialStore } from "../credentials.ts";
import { Translator } from "../translator.ts";
import { canonicalCredentialDestination } from "../../shared/settings.ts";

const text = "I will inspect the configuration and verify the result.";
const other = "We should test the changes before deploying them.";
const translation = "我会检查配置并验证结果。";
const startSettings = {
  ...DEFAULT_TRANSLATION_SETTINGS, baseUrl: "http://127.0.0.1:12345/v1", apiKeyEnvVar: "", timeoutMs: 3000,
};

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

function jsonReply(translated = translation): Response {
  return Response.json({ choices: [{ message: { content: translated } }] });
}

async function makeTranslator(t: TestContext, fetch: typeof globalThis.fetch, overrides: Partial<TranslationSettingsValues> = {}) {
  const root = await mkdtemp(join(tmpdir(), "thinking-translate-engine-"));
  const cache = new TranslationCache(root);
  const credentials = new CredentialStore(root);
  const translator = new Translator({ settings: { ...startSettings, ...overrides }, cache, credentials, fetch });
  t.after(async () => {
    try {
      await translator.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  return { translator, cache, credentials, root };
}

function sourceText(init?: RequestInit): string {
  return JSON.parse(String(init?.body)).messages[1].content;
}

function mockStream(signal?: AbortSignal | null) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const abort = () => controller.error(new Error("Mock transport aborted"));
  const body = new ReadableStream<Uint8Array>({
    start(streamController) { controller = streamController; },
    cancel() { signal?.removeEventListener("abort", abort); },
  });
  signal?.addEventListener("abort", abort, { once: true });
  const send = (value: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
  return {
    // Node accepts a stream body even though React Native's merged Response type omits it.
    response: new Response(body as unknown as ConstructorParameters<typeof Response>[0], {
      headers: { "content-type": "text/event-stream" },
    }),
    send,
    sendDelta(delta: string) { send({ choices: [{ delta: { content: delta } }] }); },
    close() {
      signal?.removeEventListener("abort", abort);
      controller.close();
    },
  };
}

test("concurrent streams and RPC share one upstream and replay the accumulated text to a late subscriber", { timeout: 5000 }, async (t) => {
  const requested = gate();
  const firstDelta = gate();
  const replayed = gate();
  let requests = 0;
  let transport!: ReturnType<typeof mockStream>;
  let upstreamSignal: AbortSignal | null | undefined;
  const { translator } = await makeTranslator(t, async (_request, init) => {
    requests += 1;
    upstreamSignal = init?.signal;
    transport = mockStream(upstreamSignal);
    requested.open();
    return transport.response;
  });
  const firstAbort = new AbortController();
  const first: TranslationStreamEvent[] = [];
  const second: TranslationStreamEvent[] = [];
  const initial = translator.streamTranslate({ text }, {
    signal: firstAbort.signal,
    push(event) {
      first.push(event);
      if (event.type === "delta") firstDelta.open();
    },
  });
  await requested.wait;
  transport.sendDelta("我会");
  await firstDelta.wait;
  const joining = translator.streamTranslate({ text: ` ${text} `, segmentKey: "later" }, {
    signal: new AbortController().signal,
    push(event) {
      second.push(event);
      if (event.type === "delta") replayed.open();
    },
  });
  await replayed.wait;
  const rpc = translator.translateOnce({ text, forceRefresh: true });
  firstAbort.abort();
  await initial;
  assert.equal(requests, 1);
  assert.equal(upstreamSignal?.aborted, false);
  transport.sendDelta("检查配置并验证结果。");
  transport.close();
  await joining;
  assert.deepEqual(first.map((event) => event.type), ["started", "delta"]);
  assert.deepEqual(second.slice(0, 3), [
    { type: "started", fromCache: false },
    { type: "delta", delta: "我会", fullText: "我会" },
    { type: "delta", delta: "检查配置并验证结果。", fullText: translation },
  ]);
  assert.equal(second[3].type, "done");
  const result = await rpc;
  assert.equal(result.ok && result.translatedText, translation);
  assert.equal(requests, 1);
});

test("the final cancellation aborts upstream and a fresh caller starts another request", { timeout: 5000 }, async (t) => {
  const requested = gate();
  const aborted = gate();
  let requests = 0;
  const { translator } = await makeTranslator(t, async (_request, init) => {
    if (++requests === 1) {
      const stream = mockStream(init?.signal);
      init?.signal?.addEventListener("abort", aborted.open, { once: true });
      requested.open();
      return stream.response;
    }
    return jsonReply();
  });
  const firstAbort = new AbortController();
  const lastAbort = new AbortController();
  const first = translator.translateOnce({ text }, firstAbort.signal);
  await requested.wait;
  const last = translator.translateOnce({ text }, lastAbort.signal);
  firstAbort.abort();
  assert.equal((await first).ok, false);
  assert.equal(requests, 1);
  lastAbort.abort();
  const result = await last;
  assert.equal(!result.ok && result.code, "aborted");
  await aborted.wait;
  assert.deepEqual(await translator.lookupCache([text]), [{ hit: false }]);
  assert.equal((await translator.translateOnce({ text })).ok, true);
  assert.equal(requests, 2);
});

test("queue cancellation removes the waiter and maxConcurrency hot updates release the next request", { timeout: 5000 }, async (t) => {
  const firstRunning = gate();
  const releaseFirst = gate();
  const thirdRunning = gate();
  const requested: string[] = [];
  const { translator } = await makeTranslator(t, async (_request, init) => {
    const source = sourceText(init);
    requested.push(source);
    if (source === text) {
      firstRunning.open();
      await releaseFirst.wait;
    } else {
      thirdRunning.open();
    }
    return jsonReply();
  }, { maxConcurrency: 1 });
  t.after(releaseFirst.open);
  const third = "We should confirm the queue can move forward.";
  const active = translator.translateOnce({ text });
  await firstRunning.wait;
  const cancellation = new AbortController();
  const queued = translator.translateOnce({ text: other }, cancellation.signal);
  const waiting = translator.translateOnce({ text: third });
  await nextTurn();
  assert.deepEqual(requested, [text]);
  cancellation.abort();
  const cancelled = await queued;
  assert.equal(!cancelled.ok && cancelled.code, "aborted");
  assert.deepEqual(requested, [text]);
  translator.updateSettings({ ...startSettings, maxConcurrency: 2 });
  await thirdRunning.wait;
  releaseFirst.open();
  assert.equal((await active).ok, true);
  assert.equal((await waiting).ok, true);
  assert.deepEqual(requested, [text, third]);
});

test("retries a 429 and a transport failure up to two times before any text arrives", { timeout: 5000 }, async (t) => {
  let requests = 0;
  const { translator } = await makeTranslator(t, async () => {
    if (++requests === 1) return new Response("rate limit", { status: 429 });
    if (requests === 2) throw new Error("transport failed");
    return jsonReply();
  });
  const result = await translator.translateOnce({ text });
  assert.equal(result.ok && result.translatedText, translation);
  assert.equal(requests, 3);
});

test("attempt timeout aborts its upstream and retries when no delta was delivered", { timeout: 5000 }, async (t) => {
  let requests = 0;
  let timedOutSignal: AbortSignal | null | undefined;
  const { translator } = await makeTranslator(t, async (_request, init) => {
    if (++requests === 1) {
      timedOutSignal = init?.signal;
      return mockStream(timedOutSignal).response;
    }
    return jsonReply();
  }, { timeoutMs: 20 });
  assert.equal((await translator.translateOnce({ text })).ok, true);
  assert.equal(timedOutSignal?.aborted, true);
  assert.equal(requests, 2);
});

test("cancellation interrupts retry backoff and leaves no cache entry", { timeout: 5000 }, async (t) => {
  let requests = 0;
  const received429 = gate();
  const { translator } = await makeTranslator(t, async () => {
    requests += 1;
    received429.open();
    return new Response(null, { status: 429 });
  });
  const controller = new AbortController();
  const pending = translator.translateOnce({ text }, controller.signal);
  await received429.wait;
  await nextTurn();
  controller.abort();
  const result = await pending;
  assert.equal(!result.ok && result.code, "aborted");
  await translator.dispose();
  assert.equal(requests, 1);
  assert.deepEqual(await translator.lookupCache([text]), [{ hit: false }]);
});

test("reports a retryable provider error after a delta without retrying or caching partial text", { timeout: 5000 }, async (t) => {
  let requests = 0;
  const { translator } = await makeTranslator(t, async (_request, init) => {
    requests += 1;
    const transport = mockStream(init?.signal);
    transport.sendDelta("我会");
    transport.send({ error: { code: 503, message: "provider detail" } });
    transport.close();
    return transport.response;
  });
  const events: TranslationStreamEvent[] = [];
  await translator.streamTranslate({ text }, { signal: new AbortController().signal, push: (event) => { events.push(event); } });
  assert.deepEqual(events.map((event) => event.type), ["started", "delta", "error"]);
  const error = events.at(-1);
  assert.equal(error?.type === "error" && error.statusCode, 503);
  assert.equal(requests, 1);
  assert.deepEqual(await translator.lookupCache([text]), [{ hit: false }]);
});

test("uses cache hits, bypasses hits for force refresh, and skips same-language and code-only input", async (t) => {
  let requests = 0;
  const { translator } = await makeTranslator(t, async () => jsonReply(`译文 ${++requests}`));
  const sameLanguage = await translator.translateOnce({ text: ` ${text} `, targetLanguage: "en" });
  assert.equal(sameLanguage.ok && sameLanguage.translatedText, ` ${text} `);
  assert.equal(sameLanguage.ok && sameLanguage.skipReason, "same_language");
  const code = await translator.translateOnce({ text: "```js\nconst checked = true;\n```" });
  assert.equal(code.ok && code.skipReason, "empty");
  assert.equal(requests, 0);

  const uncached = await translator.translateOnce({ text });
  assert.equal(uncached.ok && uncached.fromCache, false);
  assert.deepEqual(await translator.lookupCache([text, other]), [{ hit: true, translatedText: "译文 1", skipped: false, detectedLanguage: "en" }, { hit: false }]);
  const events: TranslationStreamEvent[] = [];
  await translator.streamTranslate({ text }, { signal: new AbortController().signal, push: (event) => { events.push(event); } });
  assert.deepEqual(events[0], { type: "started", fromCache: true });
  assert.equal(events[1]?.type, "done");
  const refreshed = await translator.translateOnce({ text, forceRefresh: true });
  assert.equal(refreshed.ok && refreshed.translatedText, "译文 2");
  assert.equal(requests, 2);
});

test("looks up persisted streaming translations by context and falls back to context-free entries", async (t) => {
  const contextHint = " Previous segment ";
  const targetLanguage = startSettings.targetLanguage;
  const contextualTranslation = "我会根据上文检查配置并验证结果。";
  let requests = 0;
  const fetch: typeof globalThis.fetch = async (_request, init) => {
    if (++requests === 1) return jsonReply();
    const transport = mockStream(init?.signal);
    transport.sendDelta(contextualTranslation);
    transport.close();
    return transport.response;
  };
  const { translator, credentials, root } = await makeTranslator(t, fetch);
  assert.equal((await translator.translateOnce({ text, targetLanguage })).ok, true);
  const events: TranslationStreamEvent[] = [];
  await translator.streamTranslate({ text, targetLanguage, contextHint }, {
    signal: new AbortController().signal,
    push: (event) => { events.push(event); },
  });
  assert.equal(events.at(-1)?.type, "done");
  await translator.dispose();

  const reader = new Translator({ settings: startSettings, cache: new TranslationCache(root), credentials, fetch });
  try {
    const contextFreeHit = { hit: true, translatedText: translation, skipped: false, detectedLanguage: "en" };
    assert.deepEqual(
      await reader.lookupCache([text, text, text, other], targetLanguage, [null, contextHint, "prev", null]),
      [
        contextFreeHit,
        { ...contextFreeHit, translatedText: contextualTranslation },
        contextFreeHit,
        { hit: false },
      ],
    );
    assert.deepEqual(await reader.lookupCache([text, other]), [contextFreeHit, { hit: false }]);
    assert.equal(requests, 2);
  } finally {
    await reader.dispose();
  }
});

test("splits long prose into sequenced bounded requests and preserves oversized fenced code verbatim", async (t) => {
  const first = "We must check the config and review the test output. ".repeat(95).trim();
  const fenced = `\`\`\`text\n${"metadata payload\n".repeat(280)}\`\`\``;
  const longText = `${first}\n\n${fenced}\n\n${other}`;
  const requests: string[] = [];
  const { translator } = await makeTranslator(t, async (_request, init) => {
    const source = sourceText(init);
    assert.ok(source.length <= 4000, "upstream request exceeded the source limit");
    requests.push(source);
    return jsonReply(source);
  });
  const result = await translator.translateOnce({ text: longText, contextHint: "Vocabulary reference" });
  assert.equal(result.ok && result.translatedText, longText);
  assert.ok(requests.length >= 3);
  assert.equal(requests.at(-1), other);
  assert.ok(requests.every((request) => !request.includes("metadata payload")));
  assert.deepEqual(await translator.lookupCache([longText]), [{ hit: false }]);
});

test("does not probe an untrusted test destination with a saved key from another destination", async (t) => {
  const originalEnv = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "env-key-for-trusted-destination";
  t.after(() => {
    if (originalEnv === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalEnv;
  });
  const trustedBaseUrl = "https://trusted.example/v1";
  const trustedDestination = canonicalCredentialDestination("openai-compatible", trustedBaseUrl)!;
  let fetches = 0;
  const { translator, credentials } = await makeTranslator(t, async () => {
    fetches += 1;
    return jsonReply();
  }, { baseUrl: trustedBaseUrl, apiKeyEnvVar: "OPENAI_API_KEY" });
  credentials.setStoredKey(trustedDestination, { provider: "openai-compatible", baseUrl: trustedBaseUrl }, "sk-trusted-key");

  const result = await translator.testConnection({ baseUrl: "https://untrusted.example/v1" });
  assert.equal(!result.ok && result.code, "not_configured");
  assert.equal(fetches, 0);
});

test("uses an explicit test key only for the untrusted destination and never falls back to the old key", async (t) => {
  const trustedBaseUrl = "https://trusted.example/v1";
  const trustedDestination = canonicalCredentialDestination("openai-compatible", trustedBaseUrl)!;
  const requests: { url: string; authorization: string | null }[] = [];
  const { translator, credentials } = await makeTranslator(t, async (request, init) => {
    requests.push({ url: String(request), authorization: new Headers(init?.headers).get("authorization") });
    return jsonReply();
  }, { baseUrl: trustedBaseUrl, apiKeyEnvVar: "OPENAI_API_KEY" });
  credentials.setStoredKey(trustedDestination, { provider: "openai-compatible", baseUrl: trustedBaseUrl }, "sk-trusted-key");

  const result = await translator.testConnection({ baseUrl: "https://untrusted.example/v1", apiKey: "sk-dest-b-only" });
  assert.equal(result.ok, true);
  assert.deepEqual(requests, [{
    url: "https://untrusted.example/v1/chat/completions",
    authorization: "Bearer " + "sk-dest-b-only",
  }]);
});

test("tests google-free without a saved key or credential headers", async (t) => {
  let calls = 0;
  let requestHeaders: Headers | undefined;
  const { translator } = await makeTranslator(t, async (_request, init) => {
    calls += 1;
    requestHeaders = new Headers(init?.headers);
    return Response.json([[["translated without a key", "I will check the configuration and verify the result."]]]);
  });

  const result = await translator.testConnection({ provider: "google-free" });
  assert.equal(result.ok, true);
  assert.equal(calls, 1);
  assert.equal(requestHeaders?.has("authorization"), false);
  assert.equal(requestHeaders?.has("x-api-key"), false);
  assert.equal(requestHeaders?.has("x-goog-api-key"), false);
});

test("allows an unconfigured loopback test without sending a daemon environment credential", async (t) => {
  const originalEnv = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "must-not-reach-loopback";
  t.after(() => {
    if (originalEnv === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalEnv;
  });
  let authorization: string | null = "unexpected";
  const { translator } = await makeTranslator(t, async (_request, init) => {
    authorization = new Headers(init?.headers).get("authorization");
    return jsonReply();
  }, { baseUrl: "https://trusted.example/v1", apiKeyEnvVar: "OPENAI_API_KEY" });

  const result = await translator.testConnection({ baseUrl: "http://127.0.0.1:11434/v1" });
  assert.equal(result.ok, true);
  assert.equal(authorization, null);
});

test("switching destinations never sends the old credential, while an explicitly approved environment binding does", async (t) => {
  const originalEnv = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "env-for-destination-b";
  t.after(() => {
    if (originalEnv === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalEnv;
  });
  const baseA = "https://trusted.example/v1";
  const baseB = "https://second.example/v1";
  const destinationA = canonicalCredentialDestination("openai-compatible", baseA)!;
  const destinationB = canonicalCredentialDestination("openai-compatible", baseB)!;
  const requests: { url: string; authorization: string | null }[] = [];
  const { translator, credentials } = await makeTranslator(t, async (request, init) => {
    requests.push({ url: String(request), authorization: new Headers(init?.headers).get("authorization") });
    return jsonReply();
  }, { baseUrl: baseA, apiKeyEnvVar: "OPENAI_API_KEY" });
  credentials.setStoredKey(destinationA, { provider: "openai-compatible", baseUrl: baseA }, "sk-destination-a");

  translator.updateSettings({ ...startSettings, baseUrl: baseB, apiKeyEnvVar: "OPENAI_API_KEY" });
  const missing = await translator.translateOnce({ text });
  assert.equal(!missing.ok && missing.code, "not_configured");
  assert.equal(requests.length, 0);

  credentials.setStoredKey(destinationB, { provider: "openai-compatible", baseUrl: baseB }, "sk-destination-b");
  const stored = await translator.translateOnce({ text, forceRefresh: true });
  assert.equal(stored.ok, true);
  assert.equal(requests.at(-1)?.authorization, "Bearer sk-destination-b");

  credentials.clearStoredKey(destinationB);
  translator.updateSettings({ ...startSettings, baseUrl: baseB, apiKeyEnvVar: "OPENAI_API_KEY", apiKeyEnvVarDestination: destinationB });
  const approvedEnv = await translator.translateOnce({ text, forceRefresh: true });
  assert.equal(approvedEnv.ok, true);
  assert.equal(requests.at(-1)?.authorization, "Bearer env-for-destination-b");
  assert.equal(requests.some((request) => request.authorization === "Bearer sk-destination-a"), false);
});

test("connection testing honors overrides and plugin disposal cancels work and persists completed translations", { timeout: 5000 }, async (t) => {
  const running = gate();
  let probeSignal: AbortSignal | null | undefined;
  const { translator, root } = await makeTranslator(t, async (request, init) => {
    if (String(request).includes(":12345")) return jsonReply();
    assert.equal(String(request), "http://127.0.0.1:54321/v1/chat/completions");
    assert.equal(JSON.parse(String(init?.body)).model, "probe-model");
    probeSignal = init?.signal;
    running.open();
    return mockStream(probeSignal).response;
  });
  assert.equal((await translator.translateOnce({ text })).ok, true);
  const pending = translator.testConnection({ baseUrl: "http://127.0.0.1:54321/v1", model: "probe-model" });
  await running.wait;
  await translator.dispose();
  assert.equal(probeSignal?.aborted, true);
  const probe = await pending;
  assert.equal(!probe.ok && probe.code, "aborted");
  const disk = new TranslationCache(root);
  assert.equal((await disk.getStats()).diskEntries, 1);
  await disk.close();
});
