import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import timers, { setImmediate as nextTurn } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { TranslationStreamEvent } from "../../shared/contracts.ts";
import {
  canonicalCredentialDestination, computeTranslationProfileFingerprint, DEFAULT_TRANSLATION_SETTINGS,
  type TranslationSettingsValues,
} from "../../shared/settings.ts";
import { TranslationCache } from "../cache.ts";
import { CredentialStore } from "../credentials.ts";
import { Translator } from "../translator.ts";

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

const azureSettings = {
  ...DEFAULT_TRANSLATION_SETTINGS,
  provider: "azure-translator",
  targetLanguage: "ko",
  baseUrl: "https://api.cognitive.microsofttranslator.com",
  model: "global",
  apiKeyEnvVar: "AZURE_TRANSLATOR_KEY",
} as const;

test("Azure preserves long inline code, fenced blocks, line endings and indentation", async (t) => {
  const inline = "`" + "privateIdentifier".repeat(320) + "`";
  const fence = "```ts\r\nconst localOnly = true;\r\n```\r\n";
  const source = "  - Check " + inline + "\r\n\r\n" + fence + "  > Inspect src/private/entry.ts  \r\n";
  const resultText = source.replace("Check", "확인").replace("Inspect", "검토");
  let requests = 0;
  const settings = azureSettings;
  const { translator, credentials } = await makeTranslator(t, async (request, init) => {
    requests += 1;
    const url = new URL(String(request));
    assert.equal(url.origin, settings.baseUrl);
    assert.equal(url.searchParams.get("to"), "ko");
    const body: { Text: string }[] = JSON.parse(String(init?.body));
    assert.ok(body.every(({ Text }) => !/privateIdentifier|localOnly|src\/private|previous reasoning/.test(Text)));
    return Response.json(body.map(({ Text }) => ({
      translations: [{ text: Text.replace("Check", "확인").replace("Inspect", "검토") }],
    })));
  }, settings);
  const destination = canonicalCredentialDestination(settings.provider, settings.baseUrl)!;
  // Credential resolution is confined to the Azure destination, regardless of the daemon's OpenAI configuration.
  const resolveKey = t.mock.method(credentials, "resolveApiKey", () => null);
  const unavailable = await translator.translateOnce({ text: source });
  assert.ok(!unavailable.ok && unavailable.code === "not_configured");
  assert.deepEqual(resolveKey.mock.calls.map(({ arguments: args }) => args[0]), [
    { destination, apiKeyEnvVar: "AZURE_TRANSLATOR_KEY", allowEnv: true },
  ]);
  resolveKey.mock.restore();
  assert.equal(requests, 0);
  credentials.setStoredKey(destination, settings, "azure-fixture-key");

  const translated = await translator.translateOnce({ text: source, contextHint: "previous reasoning" });
  assert.ok(translated.ok && translated.complete);
  assert.equal(translated.translatedText, resultText);
  assert.equal(translated.provider, "azure-translator");
  assert.equal(requests, 2);
  const cached = await translator.translateOnce({ text: source, contextHint: "different context" });
  assert.ok(cached.ok && cached.fromCache);
  assert.equal(cached.translatedText, resultText);
  assert.equal(requests, 2);
  assert.deepEqual(await translator.lookupCache([source.trim()]), [{ hit: false }]);
});

test("Azure returns original lines when protection fails and leaves the result uncached", async (t) => {
  const settings = azureSettings;
  const source = "- Inspect `localName\nlongSuffix`\n- Continue";
  const { translator, credentials } = await makeTranslator(t, async () => Response.json([
    { translations: [{ text: "<div>검토 __PT_0___</div>" }] },
    { translations: [{ text: "<div>계속</div>" }] },
  ]), settings);
  credentials.setStoredKey(canonicalCredentialDestination(settings.provider, settings.baseUrl)!, settings, "azure-fixture-key");
  const result = await translator.translateOnce({ text: source });
  assert.ok(result.ok);
  assert.equal(result.complete, false);
  assert.equal(result.translatedText, "- Inspect `localName\nlongSuffix`\n- 계속");
  assert.deepEqual(await translator.lookupCache([source]), [{ hit: false }]);
});

test("Azure never sends the stored key to a different proxy route and never retries exhausted free quota", async (t) => {
  const settings = {
    ...azureSettings, baseUrl: "https://proxy.example.test", apiKeyEnvVar: "",
  };
  const alternate = { ...settings, baseUrl: settings.baseUrl + "/translator/text/v3.0" };
  const destination = canonicalCredentialDestination(settings.provider, settings.baseUrl)!;
  const alternateDestination = canonicalCredentialDestination(alternate.provider, alternate.baseUrl)!;
  let requests = 0;
  const { translator, credentials } = await makeTranslator(t, async (url, init) => {
    requests += 1;
    assert.equal(new URL(String(url)).pathname, "/translator/text/v3.0/translate");
    assert.equal(new Headers(init?.headers).get("ocp-apim-subscription-key"), "separate-azure-fixture");
    return Response.json({ error: { code: 403001 } }, { status: 403 });
  }, settings);
  credentials.setStoredKey(destination, settings, "root-azure-fixture");
  translator.updateSettings(alternate);
  const unavailable = await translator.translateOnce({ text });
  assert.ok(!unavailable.ok && unavailable.code === "not_configured");
  assert.equal(requests, 0);
  credentials.setStoredKey(alternateDestination, alternate, "separate-azure-fixture");
  const exhausted = await translator.translateOnce({ text });
  assert.ok(!exhausted.ok && exhausted.code === "rate_limited");
  assert.equal(exhausted.statusCode, 403);
  assert.equal(exhausted.retryable, false);
  assert.equal(requests, 1);
});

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
  const close = () => {
    signal?.removeEventListener("abort", abort);
    controller.close();
  };
  return {
    // Node accepts a stream body even though React Native's merged Response type omits it.
    response: new Response(body as unknown as ConstructorParameters<typeof Response>[0], {
      headers: { "content-type": "text/event-stream" },
    }),
    send,
    sendDelta(delta: string) { send({ choices: [{ delta: { content: delta } }] }); },
    close,
    finish() { send({ choices: [{ finish_reason: "stop" }] }); close(); },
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
  const rpc = translator.translateOnce({ text });
  firstAbort.abort();
  await initial;
  assert.equal(requests, 1);
  assert.equal(upstreamSignal?.aborted, false);
  transport.sendDelta("检查配置并验证结果。");
  transport.finish();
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
  assert.equal(result.ok && result.complete, true);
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
    transport.finish();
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

  const cache = new TranslationCache(root);
  const reader = new Translator({ settings: startSettings, cache, credentials, fetch });
  try {
    const contextFreeHit = { hit: true, translatedText: translation, skipped: false, detectedLanguage: "en" };
    assert.deepEqual(
      await reader.lookupCache([text, text, text, other], targetLanguage, [null, contextHint, "prev", "missing hint"]),
      [
        contextFreeHit,
        { ...contextFreeHit, translatedText: contextualTranslation },
        contextFreeHit,
        { hit: false },
      ],
    );
    const stats = await cache.getStats();
    assert.equal(stats.hits, 2);
    assert.equal(stats.misses, 2);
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
  const unsavedBaseUrl = "https://untrusted.example/v1";
  const unsavedDestination = canonicalCredentialDestination("openai-compatible", unsavedBaseUrl)!;
  credentials.setStoredKey(unsavedDestination, { provider: "openai-compatible", baseUrl: unsavedBaseUrl }, "fixture-stale-key");
  const keyRead = t.mock.method(credentials, "resolveApiKey");

  const result = await translator.testConnection({ baseUrl: unsavedBaseUrl });
  assert.equal(!result.ok && result.code, "not_configured");
  assert.equal(!result.ok && result.message, "Enter an API key for this destination or save the provider configuration first.");
  assert.equal(keyRead.mock.callCount(), 0);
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

test("preserves short quoted fences and retries the next prose piece with Retry-After", async (t) => {
  const fence = "> ~~~ts\n> const unchanged = true;  \n>\n> ~~~";
  const input = `${text}\n\n${fence}\n\n${other}`;
  const sources: string[] = [];
  const { translator } = await makeTranslator(t, async (_request, init) => {
    const source = sourceText(init);
    sources.push(source);
    if (sources.length === 2) return new Response(null, { status: 503, headers: { "retry-after": "0" } });
    return jsonReply(source);
  });
  const delay = t.mock.method(timers, "setTimeout");
  syncBuiltinESMExports();
  try {
    const result = await translator.translateOnce({ text: input });
    assert.equal(result.ok && result.translatedText, input);
    assert.equal(result.ok && result.complete, true);
    assert.deepEqual(sources, [text, other, other]);
    assert.deepEqual(delay.mock.calls.map((call) => call.arguments[0]), [0]);
  } finally {
    delay.mock.restore();
    syncBuiltinESMExports();
  }
});

test("keeps leading fence indentation and trailing fence line endings separate in cache entries", async (t) => {
  const inputs = [
    `  \`\`\`js\nunchanged();\n\`\`\`\n\n${text}`,
    `\`\`\`js\nunchanged();\n\`\`\`\n\n${text}`,
    `${text}\r\n\r\n~~~ts\r\nunchanged();\r\n~~~  \r\n`,
    `${text}\r\n\r\n~~~ts\r\nunchanged();\r\n~~~`,
  ];
  let requests = 0;
  const { translator } = await makeTranslator(t, async (_request, init) => {
    requests += 1;
    return jsonReply(sourceText(init));
  });
  for (const text of inputs) {
    const result = await translator.translateOnce({ text });
    assert.ok(result.ok && !result.fromCache);
    assert.equal(result.translatedText, text);
  }
  assert.equal(requests, inputs.length);
});

test("reports a compatible EOF as incomplete and caches only fully confirmed translations", async (t) => {
  const settings = { ...startSettings, customPrompt: "Keep identifiers verbatim." };
  let calls = 0;
  const { translator, cache } = await makeTranslator(t, async (_request, init) => {
    const transport = mockStream(init?.signal);
    transport.sendDelta(translation);
    if (++calls === 1) transport.close();
    else transport.finish();
    return transport.response;
  }, settings);

  const events: TranslationStreamEvent[] = [];
  await translator.streamTranslate({ text, streamDeltas: false }, {
    signal: new AbortController().signal, push: (event) => { events.push(event); },
  });
  assert.deepEqual(events.map((event) => event.type), ["started", "done"]);
  const done = events[1];
  assert.ok(done.type === "done");
  assert.equal(done.translatedText, translation);
  assert.equal(done.complete, false);
  assert.equal(done.configFingerprint, computeTranslationProfileFingerprint(settings));
  assert.equal((await cache.getStats()).memoryEntries, 0);
  assert.deepEqual(await translator.lookupCache([text]), [{ hit: false }]);

  const result = await translator.translateOnce({ text });
  assert.ok(result.ok);
  assert.equal(result.complete, true);
  assert.equal(result.configFingerprint, done.configFingerprint);
  assert.equal((await cache.getStats()).memoryEntries, 1);
  const cached = await translator.translateOnce({ text });
  assert.ok(cached.ok && cached.fromCache && cached.complete);
  assert.equal(calls, 2);
});

test("leaves a whole multi-piece translation uncached when any piece lacks a terminal event", async (t) => {
  const input = `${text}\n\n~~~js\nunchanged()\n~~~\n\n${other}`;
  const { translator, cache } = await makeTranslator(t, async (_request, init) => {
    const source = sourceText(init);
    const transport = mockStream(init?.signal);
    transport.sendDelta(source);
    if (source === text) transport.close();
    else transport.finish();
    return transport.response;
  });
  const result = await translator.translateOnce({ text: input });
  assert.equal(result.ok && result.translatedText, input);
  assert.equal(result.ok && result.complete, false);
  assert.equal((await cache.getStats()).memoryEntries, 0);
});

test("fails filtered OpenAI and unsafe Gemini translations without caching partial text", async (t) => {
  for (const provider of ["openai-compatible", "gemini"] as const) {
    const baseUrl = "https://fixture.example/v1";
    const { translator, credentials, cache } = await makeTranslator(t, async (_request, init) => {
      const transport = mockStream(init?.signal);
      if (provider === "gemini") {
        transport.send({ candidates: [{ content: { parts: [{ text: "部分译文" }] } }] });
        transport.send({ candidates: [{ finishReason: "SAFETY" }] });
      } else {
        transport.sendDelta("部分译文");
        transport.send({ choices: [{ finish_reason: "content_filter" }] });
      }
      transport.close();
      return transport.response;
    }, { provider, baseUrl });
    credentials.setStoredKey(canonicalCredentialDestination(provider, baseUrl)!, { provider, baseUrl }, "fixture-provider-key");
    const events: TranslationStreamEvent[] = [];
    await translator.streamTranslate({ text, streamDeltas: false }, {
      signal: new AbortController().signal, push: (event) => { events.push(event); },
    });
    assert.deepEqual(events.map(({ type }) => type), ["started", "error"]);
    const error = events[1];
    assert.ok(error.type === "error");
    assert.equal(error.code, "upstream_error");
    assert.equal(error.retryable, false);
    assert.equal((await cache.getStats()).memoryEntries, 0);
  }
});

test("force refresh and credential rotations isolate in-flight requests", { timeout: 5000 }, async (t) => {
  const baseUrl = "https://fixture.example/v1";
  const destination = canonicalCredentialDestination("openai-compatible", baseUrl)!;
  const meta = { provider: "openai-compatible", baseUrl } as const;
  const ready = [gate(), gate(), gate()];
  const requests: { stream: ReturnType<typeof mockStream>; authorization: string | null }[] = [];
  const { translator, credentials } = await makeTranslator(t, async (_request, init) => {
    const stream = mockStream(init?.signal);
    requests.push({ stream, authorization: new Headers(init?.headers).get("authorization") });
    ready[requests.length - 1].open();
    return stream.response;
  }, { baseUrl });
  credentials.setStoredKey(destination, meta, "fixture-first-key");
  const initial = translator.translateOnce({ text });
  await ready[0].wait;
  const forced = translator.translateOnce({ text, forceRefresh: true });
  await ready[1].wait;
  credentials.setStoredKey(destination, meta, "fixture-rotated-key");
  const rotated = translator.translateOnce({ text });
  await ready[2].wait;
  assert.deepEqual(requests.map(({ authorization }) => authorization), [
    "Bearer fixture-first-key", "Bearer fixture-first-key", "Bearer fixture-rotated-key",
  ]);
  for (const [index, { stream }] of requests.entries()) {
    stream.sendDelta(`译文 ${index}`);
    stream.finish();
  }
  const results = await Promise.all([initial, forced, rotated]);
  assert.deepEqual(results.map((result) => result.ok && result.translatedText), ["译文 0", "译文 1", "译文 2"]);
});

test("disabling translation aborts active and queued jobs including forced refreshes", { timeout: 5000 }, async (t) => {
  const running = gate();
  let attempts = 0;
  let upstreamSignal: AbortSignal | null | undefined;
  const { translator, cache } = await makeTranslator(t, async (_request, init) => {
    if (++attempts > 1) return jsonReply();
    upstreamSignal = init?.signal;
    const stream = mockStream(upstreamSignal);
    running.open();
    return stream.response;
  }, { maxConcurrency: 1 });
  const active = translator.translateOnce({ text, forceRefresh: true });
  await running.wait;
  const queued = translator.translateOnce({ text: other, forceRefresh: true });
  await nextTurn();
  translator.updateSettings({ ...startSettings, enabled: false, maxConcurrency: 8 });
  for (const request of [active, queued, translator.translateOnce({ text })]) {
    const result = await request;
    assert.ok(!result.ok);
    assert.equal(result.code, "disabled");
    assert.equal(result.retryable, false);
  }
  assert.equal(upstreamSignal?.aborted, true);
  assert.equal(attempts, 1);
  assert.equal((await cache.getStats()).memoryEntries, 0);
  assert.equal((await translator.testConnection()).ok, true);
  translator.updateSettings(startSettings, false);
  const unavailable = await translator.translateOnce({ text });
  assert.equal(!unavailable.ok && unavailable.code, "disabled");
  translator.updateSettings(startSettings);
  assert.equal((await translator.translateOnce({ text })).ok, true);
  assert.equal(attempts, 3);
});

test("a delta-free subscription still aborts upstream after its only subscriber cancels", { timeout: 5000 }, async (t) => {
  const running = gate();
  let upstreamSignal: AbortSignal | null | undefined;
  const { translator } = await makeTranslator(t, async (_request, init) => {
    upstreamSignal = init?.signal;
    const stream = mockStream(upstreamSignal);
    stream.sendDelta("部分译文");
    running.open();
    return stream.response;
  });
  const controller = new AbortController();
  const events: string[] = [];
  const pending = translator.streamTranslate({ text, streamDeltas: false }, {
    signal: controller.signal, push: (event) => { events.push(event.type); },
  });
  await running.wait;
  await nextTurn();
  controller.abort();
  await pending;
  assert.equal(upstreamSignal?.aborted, true);
  assert.deepEqual(events, ["started"]);
});

test("cache lookup skips matching prose and pure code with zero misses even when caching is off", async (t) => {
  const code = "```\nfoo();\n```";
  const { translator, cache } = await makeTranslator(t, async () => assert.fail("cache lookup called upstream"));
  const expected = [
    { hit: true, translatedText: text, skipped: true, skipReason: "same_language", detectedLanguage: "en" },
    { hit: true, translatedText: code, skipped: true, skipReason: "empty" },
  ];
  assert.deepEqual(await translator.lookupCache([text, code], "en", ["hint", "hint"]), expected);
  translator.updateSettings({ ...startSettings, cacheEnabled: false });
  assert.deepEqual(await translator.lookupCache([text, code], "en"), expected);
  assert.equal((await cache.getStats()).misses, 0);
});
