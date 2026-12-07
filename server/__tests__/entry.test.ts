import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import contribute from "../../index.server.ts";
import {
  CacheStatsSchema, compatFoldKeysRpc, CredentialStatusSchema, VividCompatStatusSchema,
  translationStreamEventSchema, translationTestConnectionOutputSchema,
  translationTranslateOutputSchema,
} from "../../shared/contracts.ts";
import { DEFAULT_TRANSLATION_SETTINGS, type translationSettingsSchema } from "../../shared/settings.ts";
import { reasoningFoldKey } from "../../shared/text.ts";

type SettingsState = PluginSettingsState<typeof translationSettingsSchema>;
type Handler = (input: unknown, context?: unknown) => unknown;

test("the plugin registers all eleven contracts and uses a settings update that overtakes initial read", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "thinking-translate-plugin-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
  const handlers = new Map<string, Handler>();
  let read!: (state: SettingsState) => void;
  const initial = new Promise<SettingsState>((resolve) => { read = resolve; });
  let update!: (state: SettingsState) => void;
  let unsubscribed = false;
  const context = {
    registerSettings(definition: { id: string }) {
      assert.equal(definition.id, "translation");
      return {
        read: () => initial,
        subscribe(callback: (state: SettingsState) => void) {
          update = callback;
          return () => { unsubscribed = true; };
        },
      };
    },
    handle(contract: { name: string }, handler: Handler) {
      assert.ok(!handlers.has(contract.name));
      handlers.set(contract.name, handler);
    },
  };
  let cleanup: ReturnType<typeof contribute> | undefined;
  t.after(async () => {
    try {
      await cleanup?.();
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
      await rm(root, { recursive: true, force: true });
    }
  });
  cleanup = contribute(context as unknown as PluginServerContext);
  assert.deepEqual([...handlers.keys()].sort(), [
    "cache.clear", "cache.stats", "compat.fold_keys", "compat.status", "credential.clear", "credential.set", "credential.status",
    "translation.lookup_cache", "translation.stream", "translation.test_connection", "translation.translate",
  ]);
  const call = (name: string, input: unknown, context?: unknown) => handlers.get(name)!(input, context);
  const values = { ...DEFAULT_TRANSLATION_SETTINGS, baseUrl: "http://localhost:1234/v1", model: "updated-local", apiKeyEnvVar: "" };
  update({ status: "ready", revision: "2", values });
  read({ status: "ready", revision: "1", values: DEFAULT_TRANSLATION_SETTINGS });

  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (request: URL, init?: RequestInit) => {
    requests.push(String(request));
    if (request.hostname === "api.cognitive.microsofttranslator.com") {
      assert.equal(new Headers(init?.headers).get("ocp-apim-subscription-key"), "fixture-azure-key");
      return Response.json([{ translations: [{ text: "<div>译文</div>" }] }]);
    }
    return Response.json({ choices: [{ message: { content: "译文" } }] });
  });
  assert.equal(CredentialStatusSchema.parse(await call("credential.status", {})).effectiveSource, "none");
  assert.equal(CredentialStatusSchema.parse(await call("credential.status", {})).keyRequired, false);
  const configured = CredentialStatusSchema.parse(await call("credential.set", { apiKey: "fixture-key-1234" }));
  assert.equal(configured.effectiveSource, "stored");
  assert.equal(configured.maskedHint, "••••1234");
  assert.equal(CredentialStatusSchema.parse(await call("credential.clear", {})).effectiveSource, "none");

  const text = "I will check the configuration.";
  const result = translationTranslateOutputSchema.parse(await call("translation.translate", { text }));
  assert.ok(result.ok);
  assert.equal(result.model, values.model);
  assert.deepEqual(await call("translation.lookup_cache", { texts: [text] }), {
    results: [{ hit: true, translatedText: "译文", skipped: false, detectedLanguage: "en" }],
  });
  const events: string[] = [];
  await call("translation.stream", { text }, {
    signal: new AbortController().signal,
    async push(event: unknown) { events.push(translationStreamEventSchema.parse(event).type); },
  });
  assert.deepEqual(events, ["started", "done"]);
  assert.equal(translationTestConnectionOutputSchema.parse(await call("translation.test_connection", {})).ok, true);
  assert.deepEqual(requests, Array(2).fill("http://localhost:1234/v1/chat/completions"));
  assert.equal(CacheStatsSchema.parse(await call("cache.stats", {})).hits, 2);
  assert.equal(CacheStatsSchema.parse(await call("cache.clear", {})).memoryEntries, 0);

  const azure = {
    provider: "azure-translator", baseUrl: "https://api.cognitive.microsofttranslator.com",
    model: "global", apiKeyEnvVar: "",
  } as const;
  const azureCredential = CredentialStatusSchema.parse(await call("credential.set", { ...azure, apiKey: "fixture-azure-key" }));
  assert.equal(azureCredential.effectiveSource, "stored");
  assert.equal(azureCredential.destination, "azure-translator:" + azure.baseUrl);
  const unsaved = translationTestConnectionOutputSchema.parse(await call("translation.test_connection", azure));
  assert.ok(!unsaved.ok && unsaved.code === "not_configured");
  assert.equal(requests.length, 2);

  update({ status: "ready", revision: "3", values: { ...values, ...azure } });
  const azureTest = translationTestConnectionOutputSchema.parse(await call("translation.test_connection", {}));
  assert.ok(azureTest.ok, azureTest.ok ? undefined : azureTest.message);
  assert.equal(azureTest.sampleOutput, "译文");
  assert.equal(requests[2], azure.baseUrl + "/translate?api-version=3.0&to=zh-Hans&textType=html");

  assert.equal(VividCompatStatusSchema.parse(await call("compat.status", {})).vividInstalled, false);
  await writeFile(join(root, "config.json"), JSON.stringify({
    pluginsEnabled: true,
    plugins: { "vivid-activity": { source: "directory", path: "/fixture/vivid-activity" } },
  }));
  assert.equal(VividCompatStatusSchema.parse(await call("compat.status", {})).vividFoldEnabled, true);
  const foldResult = await call("compat.fold_keys", { agentId: "agent-1" }, {
    paseo: {
      agents: {
        ref(agentId: string) {
          assert.equal(agentId, "agent-1");
          return {
            timeline: {
              async refetch() {
                return {
                  agent: { status: "idle" },
                  entries: ["first", "second"].map((reasoning, seqStart) => ({
                    seqStart, item: { type: "reasoning", text: reasoning },
                  })),
                };
              },
            },
          };
        },
      },
    },
  });
  assert.deepEqual(compatFoldKeysRpc.output.parse(foldResult), {
    foldedKeys: ["first", "second"].map(reasoningFoldKey),
    agentRunning: false,
  });
  await cleanup();
  cleanup = undefined;
  assert.equal(unsubscribed, true);
});

test("ordinary translation is gated during settings loading and failure until a ready update", { timeout: 5000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "thinking-translate-entry-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
  let rejectRead!: (error: Error) => void;
  let update!: (state: SettingsState) => void;
  const handlers = new Map<string, Handler>();
  const cleanup = contribute({
    registerSettings() {
      return {
        read: () => new Promise<SettingsState>((_resolve, reject) => { rejectRead = reject; }),
        subscribe(callback: (state: SettingsState) => void) {
          update = callback;
          return () => undefined;
        },
      };
    },
    handle(contract: { name: string }, handler: Handler) { handlers.set(contract.name, handler); },
  } as unknown as PluginServerContext);
  t.after(async () => {
    try {
      await cleanup();
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
      await rm(root, { recursive: true, force: true });
    }
  });
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (request: URL) => {
    requests.push(String(request));
    return Response.json({ choices: [{ message: { content: "译文" } }] });
  });

  const text = "I will inspect the configuration.";
  const call = (name: string, input: unknown, context?: unknown) => handlers.get(name)!(input, context);
  const translate = async () => translationTranslateOutputSchema.parse(await call("translation.translate", { text }));
  const assertDisabled = async () => assert.deepEqual(await translate(), {
    ok: false, code: "disabled", message: "Thinking translation is disabled.", retryable: false, statusCode: undefined,
  });
  await assertDisabled();
  const values = { ...DEFAULT_TRANSLATION_SETTINGS, baseUrl: "https://[::1]:4321/v1", apiKeyEnvVar: "" };
  assert.equal(CredentialStatusSchema.parse(await call("credential.status", { baseUrl: values.baseUrl })).keyRequired, false);
  assert.equal(CacheStatsSchema.parse(await call("cache.stats", {})).misses, 0);
  assert.equal(VividCompatStatusSchema.parse(await call("compat.status", {})).vividInstalled, false);
  assert.equal(translationTestConnectionOutputSchema.parse(await call("translation.test_connection", { baseUrl: values.baseUrl })).ok, true);
  assert.equal(requests.length, 1);

  rejectRead(new Error("fixture settings unavailable"));
  await nextTurn();
  await assertDisabled();
  const events: unknown[] = [];
  await call("translation.stream", { text }, {
    signal: new AbortController().signal,
    async push(event: unknown) { events.push(translationStreamEventSchema.parse(event)); },
  });
  assert.deepEqual(events, [{
    type: "error", code: "disabled", message: "Thinking translation is disabled.", retryable: false, statusCode: undefined,
  }]);
  assert.equal(requests.length, 1);

  update({ status: "ready", revision: "1", values });
  const result = await translate();
  assert.ok(result.ok && result.complete && result.configFingerprint);
  update({ status: "invalid", revision: "2", error: "fixture invalid settings" });
  await assertDisabled();
  update({ status: "ready", revision: "3", values: { ...values, enabled: false } });
  await assertDisabled();
  assert.deepEqual(requests, Array(2).fill("https://[::1]:4321/v1/chat/completions"));
});
