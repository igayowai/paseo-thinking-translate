import assert from "node:assert/strict";
import fs from "node:fs";
import files from "node:fs/promises";
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { makeCacheKey, TranslationCache, type CacheIdentity } from "../cache.ts";
import { CredentialStore, redactSecrets } from "../credentials.ts";
import { pluginDataDirectory } from "../storage.ts";
import {
  canonicalCredentialDestination, computeTranslationProfileFingerprint, DEFAULT_TRANSLATION_SETTINGS,
  defaultBaseUrlForProvider, defaultModelForProvider, isEnvVarApprovedForDestination, isLocalEndpointUrl,
  isValidEndpointUrl, normalizeCacheBaseUrl, PROVIDER_PRESETS, translationSettingsSchema,
} from "../../shared/settings.ts";

async function createTemp(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "thinking-translate-storage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("offers the Azure preset and preserves the upstream settings defaults", () => {
  const defaults = DEFAULT_TRANSLATION_SETTINGS;
  assert.equal(PROVIDER_PRESETS[0].id, "openai");
  const preset = PROVIDER_PRESETS.find(({ id }) => id === "azure")!;
  assert.deepEqual(preset, {
    id: "azure", label: "Azure Translator (Free 2M)", provider: "azure-translator",
    baseUrl: "https://api.cognitive.microsofttranslator.com", model: "global",
    apiKeyEnvVar: "AZURE_TRANSLATOR_KEY", requiresApiKey: true,
  });
  assert.equal(defaults.targetLanguage, "zh-CN");
  assert.equal(defaults.provider, "openai-compatible");
  assert.equal(defaults.baseUrl, "https://api.openai.com/v1");
  assert.equal(defaults.model, "gpt-4.1-mini");
  assert.equal(defaults.apiKeyEnvVar, "OPENAI_API_KEY");
  assert.equal(defaultBaseUrlForProvider(preset.provider), preset.baseUrl);
  assert.equal(defaultModelForProvider(preset.provider), preset.model);
  const saved = {
    targetLanguage: "zh-TW", provider: preset.provider, baseUrl: preset.baseUrl,
    model: "eastus", apiKeyEnvVar: preset.apiKeyEnvVar,
  } as const;
  assert.deepEqual(translationSettingsSchema.parse(saved), { ...defaults, ...saved });
});

test("canonicalizes destinations and approves only their matching environment variables", () => {
  const openai = "openai-compatible:https://api.openai.com/v1";
  assert.equal(canonicalCredentialDestination("openai-compatible", "https://api.openai.com/v1/chat/completions///?x=1#hash"), openai);
  assert.equal(canonicalCredentialDestination("anthropic", "https://api.anthropic.com/v1/messages/"), "anthropic:https://api.anthropic.com");
  assert.equal(canonicalCredentialDestination("gemini", "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent"), "gemini:https://generativelanguage.googleapis.com");
  assert.equal(canonicalCredentialDestination("openai-compatible", "https://api.example.test:8443/custom/"), "openai-compatible:https://api.example.test:8443/custom");
  assert.equal(canonicalCredentialDestination("openai-compatible", "ftp://api.example.test/v1"), null);
  assert.equal(canonicalCredentialDestination("openai-compatible", "https://user:password@api.example.test/v1"), null);
  assert.equal(canonicalCredentialDestination("google-free", "not a URL"), "google-free:https://translate.googleapis.com");
  const azureHost = "https://resource.cognitiveservices.azure.com";
  for (const suffix of ["", "/translate", "/translator/text/v3.0/", "/translator/text/v3.0/translate///?x=1#hash"]) {
    assert.equal(canonicalCredentialDestination("azure-translator", azureHost + "/proxy" + suffix), "azure-translator:" + azureHost + "/proxy");
  }
  assert.equal(isEnvVarApprovedForDestination({
    provider: "azure-translator", baseUrl: "https://api.cognitive.microsofttranslator.com/translate",
    apiKeyEnvVar: "AZURE_TRANSLATOR_KEY", approvedDestination: "",
  }), true);
  assert.equal(isEnvVarApprovedForDestination({
    provider: "azure-translator", baseUrl: azureHost, apiKeyEnvVar: "AZURE_TRANSLATOR_KEY", approvedDestination: "",
  }), false);

  assert.equal(isEnvVarApprovedForDestination({ provider: "openai-compatible", baseUrl: "https://api.openai.com/v1", apiKeyEnvVar: "OPENAI_API_KEY", approvedDestination: "" }), true);
  assert.equal(isEnvVarApprovedForDestination({ provider: "openai-compatible", baseUrl: "https://untrusted.example/v1", apiKeyEnvVar: "OPENAI_API_KEY", approvedDestination: "" }), false);
  assert.equal(isEnvVarApprovedForDestination({ provider: "openai-compatible", baseUrl: "https://untrusted.example/v1", apiKeyEnvVar: "OPENAI_API_KEY", approvedDestination: "openai-compatible:https://untrusted.example/v1" }), true);
  assert.equal(isEnvVarApprovedForDestination({ provider: "openai-compatible", baseUrl: "https://untrusted.example/v1", apiKeyEnvVar: "OPENAI_API_KEY", approvedDestination: "openai-compatible:https://other.example/v1" }), false);
  assert.equal(isEnvVarApprovedForDestination({ provider: "openai-compatible", baseUrl: "http://127.0.0.1:11434/v1", apiKeyEnvVar: "OPENAI_API_KEY", approvedDestination: "" }), false);
  assert.equal(isEnvVarApprovedForDestination({ provider: "google-free", baseUrl: "https://translate.googleapis.com", apiKeyEnvVar: "ANY_KEY", approvedDestination: "google-free:https://translate.googleapis.com" }), false);
  const binding = {
    provider: "openai-compatible", baseUrl: "https://untrusted.example/v1",
    apiKeyEnvVar: "MY_KEY", approvedDestination: "openai-compatible:https://untrusted.example/v1",
  } as const;
  assert.equal(isEnvVarApprovedForDestination({ ...binding, approvedEnvVarName: " MY_KEY " }), true);
  assert.equal(isEnvVarApprovedForDestination({ ...binding, approvedEnvVarName: "" }), true);
  assert.equal(isEnvVarApprovedForDestination({ ...binding, approvedEnvVarName: "OLD_KEY" }), false);
});

test("shares strict endpoint validation and case-sensitive profile normalization", () => {
  assert.equal(isLocalEndpointUrl(" https://[::1]:8443/v1 "), true);
  assert.equal(isLocalEndpointUrl("http://localhost.evil.com"), false);
  assert.equal(isLocalEndpointUrl("http://user@localhost"), false);
  assert.equal(isLocalEndpointUrl("ftp://127.0.0.1"), false);
  assert.equal(isValidEndpointUrl("https://localhost.evil.com"), true);
  assert.equal(isValidEndpointUrl("https://name@example.test"), false);
  assert.equal(isValidEndpointUrl(""), false);
  assert.equal(normalizeCacheBaseUrl(" HTTPS://EXAMPLE.test/Proxy/V1///?Route=A#ignored "), "https://example.test/Proxy/V1?Route=A");
  assert.equal(normalizeCacheBaseUrl(" Invalid/Proxy/// "), "Invalid/Proxy");

  const profile = { ...DEFAULT_TRANSLATION_SETTINGS, baseUrl: "https://example.test/Proxy/V1" };
  const fingerprint = computeTranslationProfileFingerprint(profile);
  assert.equal(computeTranslationProfileFingerprint({ ...profile, baseUrl: "HTTPS://EXAMPLE.TEST/Proxy/V1/#x" }), fingerprint);
  assert.notEqual(computeTranslationProfileFingerprint({ ...profile, baseUrl: "https://example.test/proxy/v1" }), fingerprint);
  assert.notEqual(computeTranslationProfileFingerprint({ ...profile, skipSameLanguage: false }), fingerprint);
});

test("scopes Azure credentials to the actual proxy route and rejects remote HTTP", () => {
  const proxy = "https://gateway.example.test/prefix";
  const versioned = proxy + "/translator/text/v3.0";
  const provider = "azure-translator";
  const rootDestination = canonicalCredentialDestination(provider, proxy);
  const versionedDestination = canonicalCredentialDestination(provider, versioned);
  assert.equal(rootDestination, "azure-translator:" + proxy);
  assert.equal(versionedDestination, "azure-translator:" + versioned);
  assert.equal(canonicalCredentialDestination(provider, proxy + "/translate///"), rootDestination);
  assert.equal(canonicalCredentialDestination(provider, versioned + "/translate/?api-version=3.0#fragment"), versionedDestination);
  assert.equal(isEnvVarApprovedForDestination({
    provider, baseUrl: versioned, apiKeyEnvVar: "TEST_AZURE_KEY", approvedDestination: rootDestination!,
  }), false);
  assert.equal(canonicalCredentialDestination(provider, "http://example.com"), null);
  assert.equal(canonicalCredentialDestination(provider, "http://localhost.example.com"), null);
  assert.equal(canonicalCredentialDestination(provider, "http://[::1]:4321/translate"), "azure-translator:http://[::1]:4321");
  assert.equal(canonicalCredentialDestination("openai-compatible", "http://example.com/v1"), "openai-compatible:http://example.com/v1");
});

test("stores v2 credentials privately and isolates every destination", async (t) => {
  const root = await createTemp(t);
  const envVar = "THINKING_TRANSLATE_TEST_KEY";
  const original = { home: process.env.PASEO_HOME, key: process.env[envVar] };
  process.env.PASEO_HOME = root;
  process.env[envVar] = "test-env-key-5678";
  t.after(() => {
    if (original.home === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = original.home;
    if (original.key === undefined) delete process.env[envVar];
    else process.env[envVar] = original.key;
  });

  const directory = join(root, "plugin-data", "paseo-thinking-translate");
  assert.equal(pluginDataDirectory(), directory);
  const credentials = new CredentialStore();
  const destinationA = canonicalCredentialDestination("openai-compatible", "https://api.openai.com/v1")!;
  const destinationB = canonicalCredentialDestination("openai-compatible", "https://untrusted.example/v1")!;
  const noProbe = credentials.getCredentialStatus({ destination: destinationA, apiKeyEnvVar: envVar, allowEnv: false });
  assert.equal(noProbe.destination, destinationA);
  assert.equal(noProbe.envVarPresent, false);
  assert.equal(noProbe.envVarApproved, false);
  assert.equal(noProbe.maskedHint, null);
  const probe = credentials.getCredentialStatus({ destination: destinationA, apiKeyEnvVar: envVar, allowEnv: false, allowEnvProbe: true });
  assert.equal(probe.envVarPresent, true);
  assert.equal(probe.maskedHint, null);

  const fakeKey = "sk-destination-a-1234";
  credentials.setStoredKey(destinationA, { provider: "openai-compatible", baseUrl: "https://api.openai.com/v1" }, ` ${fakeKey} `);
  const filename = join(directory, "secrets.json");
  // Windows only exposes a write permission bit through chmod, without owner/group distinctions.
  if (process.platform !== "win32") {
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal((await stat(filename)).mode & 0o777, 0o600);
  }
  assert.deepEqual(await readdir(directory), ["secrets.json"]);
  assert.equal(credentials.getStoredKey(destinationA), fakeKey);
  assert.equal(credentials.getStoredKey(destinationB), null);
  assert.equal(credentials.resolveApiKey({ destination: destinationB, apiKeyEnvVar: envVar, allowEnv: false }), null);
  const status = credentials.getCredentialStatus({ destination: destinationA, apiKeyEnvVar: envVar, allowEnv: false });
  assert.equal(status.maskedHint, "sk-••••1234");
  assert.equal(status.effectiveSource, "stored");
  assert.equal(status.envVarPresent, false);
  assert.ok(!JSON.stringify(status).includes(fakeKey));
  assert.throws(() => credentials.setStoredKey(destinationA, { provider: "openai-compatible", baseUrl: "https://api.openai.com/v1" }, "bad\nheader"), /Invalid API key/);
  credentials.setStoredKey(destinationB, { provider: "openai-compatible", baseUrl: "https://untrusted.example/v1" }, "sk-destination-b-5678");
  assert.equal(credentials.getStoredKey(destinationB), "sk-destination-b-5678");

  if (process.platform !== "win32") {
    await chmod(filename, 0o644);
    assert.equal(credentials.getStoredKey(destinationA), fakeKey);
    assert.equal((await stat(filename)).mode & 0o777, 0o600);
  }
  credentials.clearStoredKey(destinationA);
  assert.equal(credentials.getStoredKey(destinationA), null);
  assert.equal(credentials.getStoredKey(destinationB), "sk-destination-b-5678");
  credentials.clearStoredKey(destinationB);
  credentials.clearStoredKey(destinationB);
  assert.deepEqual(await readdir(directory), []);

  await writeFile(filename, JSON.stringify({ apiKey: "sk-unbound-old-key" }));
  assert.equal(credentials.getStoredKey(destinationA), null);
  assert.equal(credentials.resolveApiKey({ destination: destinationA, apiKeyEnvVar: envVar, allowEnv: false }), null);
  assert.equal(credentials.resolveApiKey({ destination: destinationA, apiKeyEnvVar: envVar, allowEnv: true }), process.env[envVar]);
});

test("ignores v2 entries whose map key does not match the stored provider and base URL", async (t) => {
  const root = await createTemp(t);
  const destinationA = canonicalCredentialDestination("openai-compatible", "https://trusted.example/v1")!;
  const destinationB = canonicalCredentialDestination("anthropic", "https://api.anthropic.com")!;
  await writeFile(join(root, "secrets.json"), JSON.stringify({
    version: 2,
    destinations: {
      [destinationA]: {
        apiKey: "mismatched-entry-key",
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com",
        updatedAt: new Date().toISOString(),
      },
      [destinationB]: {
        apiKey: "matching-entry-key",
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com",
        updatedAt: new Date().toISOString(),
      },
    },
  }));
  const credentials = new CredentialStore(root);
  assert.equal(credentials.getStoredKey(destinationA), null);
  assert.equal(credentials.getStoredKey(destinationB), "matching-entry-key");
});

test("preserves corrupt or unsupported credential files on set and clear", async (t) => {
  const root = await createTemp(t);
  const filename = join(root, "secrets.json");
  const credentials = new CredentialStore(root);
  const meta = { provider: "openai-compatible", baseUrl: "https://example.test/v1" } as const;
  const destination = canonicalCredentialDestination(meta.provider, meta.baseUrl)!;
  for (const contents of ['{"unfinished"', '{"version":2,"destinations":[]}', '{"version":42,"destinations":{}}']) {
    await writeFile(filename, contents);
    assert.equal(credentials.getStoredKey(destination), null);
    assert.equal(credentials.getCredentialStatus({ destination, apiKeyEnvVar: "", allowEnv: false }).hasStoredKey, false);
    assert.throws(() => credentials.setStoredKey(destination, meta, "fixture-replacement"), /corrupted or uses an unsupported format/);
    assert.throws(() => credentials.clearStoredKey(destination), /corrupted or uses an unsupported format/);
    assert.equal(await readFile(filename, "utf8"), contents);
    assert.equal(credentials.getRevision(), 0);
  }
});

test("caches credential file reads, repairs only changed permissions, and versions successful writes", async (t) => {
  const root = await createTemp(t);
  const filename = join(root, "secrets.json");
  const store = new CredentialStore(root);
  const meta = { provider: "openai-compatible", baseUrl: "https://[::1]:8443/v1" } as const;
  const destination = canonicalCredentialDestination(meta.provider, meta.baseUrl)!;
  const status = { ...meta, destination, apiKeyEnvVar: "", allowEnv: false };
  assert.equal(store.getCredentialStatus(status).keyRequired, false);
  assert.equal(store.getCredentialStatus({ ...status, provider: "anthropic" }).keyRequired, true);
  assert.equal(store.getCredentialStatus({ ...status, provider: "google-free" }).keyRequired, false);
  assert.equal(store.getCredentialStatus({ ...status, baseUrl: "http://localhost.evil.com" }).keyRequired, true);
  store.setStoredKey(destination, meta, "fixture-first-key");
  assert.equal(store.getRevision(), 1);

  const read = t.mock.method(fs, "readFileSync");
  const directoryMode = t.mock.method(fs, "chmodSync");
  const fileMode = t.mock.method(fs, "fchmodSync");
  syncBuiltinESMExports();
  try {
    assert.equal(store.getStoredKey(destination), "fixture-first-key");
    assert.equal(store.getStoredKey(destination), "fixture-first-key");
    assert.equal(read.mock.callCount(), 1);
    if (process.platform !== "win32") {
      assert.equal(directoryMode.mock.callCount(), 0);
      assert.equal(fileMode.mock.callCount(), 0);
      await chmod(root, 0o755);
      await chmod(filename, 0o644);
      assert.equal(store.getStoredKey(destination), "fixture-first-key");
      assert.equal(read.mock.callCount(), 1);
      assert.equal(directoryMode.mock.callCount(), 1);
      assert.equal(fileMode.mock.callCount(), 1);
    }

    store.setStoredKey(destination, meta, "fixture-next-key");
    assert.equal(store.getRevision(), 2);
    assert.equal(store.getStoredKey(destination), "fixture-next-key");
    assert.equal(read.mock.callCount(), 2);
    const anotherStore = new CredentialStore(root);
    anotherStore.setStoredKey(destination, meta, "fixture-external-key");
    assert.equal(store.getStoredKey(destination), "fixture-external-key");
    store.clearStoredKey(destination);
    store.clearStoredKey(destination);
    assert.equal(store.getRevision(), 3);
    assert.equal(store.getStoredKey(destination), null);
  } finally {
    read.mock.restore();
    directoryMode.mock.restore();
    fileMode.mock.restore();
    syncBuiltinESMExports();
  }
});

test("redacts raw and encoded secrets, authorization headers, API-key headers, and tokens in URLs", () => {
  const key = "fake + key / value";
  const source = [
    `literal ${key}`,
    `encoded ${encodeURIComponent(key)}`,
    `form ${new URLSearchParams({ q: key })}`,
    'Headers {"Authorization":"Bearer test-auth","x-api-key":"test-other"}',
    "aUtHoRiZaTiOn: Basic fake-basic",
    "x-goog-api-key: fake-gemini",
    "Ocp-Apim-Subscription-KEY: fake-azure-header",
    '{"ocp-apim-subscription-key":"fake-azure-json","operation":"translate"}',
    "https://example.test/?key=fake-query&x=1",
    "Authorization\" : \"test-auth2\"",
  ].join("\n");
  const result = redactSecrets(source, [key, "test-auth2"]);
  for (const secret of [key, encodeURIComponent(key), "fake+%2B+key+%2F+value", "test-auth", "test-other", "fake-basic", "fake-gemini", "fake-query"]) {
    assert.ok(!result.includes(secret), `unredacted test secret: ${secret}`);
  }
  assert.ok(result.includes("[REDACTED]"));
  assert.ok(!result.includes("fake-azure-header") && !result.includes("fake-azure-json"));
  assert.ok(result.includes('"ocp-apim-subscription-key":"[REDACTED]","operation":"translate"'));
});

const identity: CacheIdentity = {
  text: "English source", targetLanguage: "zh-CN", provider: "openai-compatible",
  model: "test-model", customPrompt: "", contextHint: "", baseUrl: "https://example.test/v1",
};
const keyFor = (id: number) => makeCacheKey({ ...identity, text: `Translation input ${id}` });
const entry = { translatedText: "译文", skipped: false, detectedLanguage: "en" };

test("cache identity trims source and includes all output-affecting inputs", () => {
  const key = makeCacheKey(identity);
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(key, makeCacheKey({ ...identity, text: ` \n${identity.text} ` }));
  const variants: Partial<CacheIdentity>[] = [
    { text: "Other text" }, { targetLanguage: "ja" }, { provider: "anthropic" }, { model: "different" },
    { customPrompt: "Preserve parentheses" }, { contextHint: "Earlier segment" }, { baseUrl: "https://other.example.test/v1" },
  ];
  for (const variant of variants) assert.notEqual(key, makeCacheKey({ ...identity, ...variant }));
  assert.equal(key, makeCacheKey({ ...identity, baseUrl: "HTTPS://EXAMPLE.TEST/v1//#ignored" }));
  assert.notEqual(key, makeCacheKey({ ...identity, baseUrl: "https://example.test/V1" }));
  for (const providerIdentity of [
    { ...identity, provider: "google-free" as const },
    { ...identity, provider: "azure-translator" as const },
    { ...identity, model: "tencent/Hunyuan-MT-7B" },
  ]) {
    assert.equal(makeCacheKey(providerIdentity), makeCacheKey({ ...providerIdentity, contextHint: "Ignored context" }));
  }
});

test("cache has a 500-entry memory LRU, 1000-entry disk LRU, and reloads and clears on disk", async (t) => {
  const root = await createTemp(t);
  const cache = new TranslationCache(root);
  for (let index = 0; index < 1000; index += 1) await cache.set(keyFor(index), entry);
  assert.deepEqual(await cache.get(keyFor(0)), entry); // Promote the oldest disk entry.
  await cache.set(keyFor(1000), entry);
  assert.equal(await cache.get(keyFor(1)), undefined);
  await cache.close();
  const stats = await cache.getStats();
  assert.deepEqual(stats, {
    memoryEntries: 500, diskEntries: 1000, hits: 1, misses: 1,
    diskBytes: (await stat(join(root, "cache.json"))).size,
  });
  assert.equal(stats.diskBytes > 0, true);
  assert.deepEqual(await readdir(root), ["cache.json"]);
  assert.ok(!(await readFile(join(root, "cache.json"), "utf8")).includes(identity.text));

  const reloaded = new TranslationCache(root);
  assert.equal((await reloaded.getStats()).memoryEntries, 0);
  assert.deepEqual(await reloaded.get(keyFor(0)), entry);
  assert.deepEqual(await reloaded.get(keyFor(1000)), entry);
  assert.equal(await reloaded.get(keyFor(1)), undefined);
  await reloaded.clear();
  assert.deepEqual(await reloaded.getStats(), { memoryEntries: 0, diskEntries: 0, hits: 0, misses: 0, diskBytes: 0 });
  assert.deepEqual(await readdir(root), []);
  await reloaded.close();
});

test("a corrupt disk snapshot is a cold cache and gets replaced atomically", async (t) => {
  const root = await createTemp(t);
  const filename = join(root, "cache.json");
  await writeFile(filename, "[{incomplete");
  const cache = new TranslationCache(root);
  assert.equal((await cache.getStats()).diskEntries, 0);
  assert.equal(await cache.get(keyFor(0)), undefined);
  await cache.set(keyFor(42), entry);
  await cache.flush();
  assert.deepEqual(JSON.parse(await readFile(filename, "utf8")), [[keyFor(42), entry]]);
  await cache.close();
});

test("sequential cold hits reuse one disk snapshot and batch read-only LRU writes", async (t) => {
  const root = await createTemp(t);
  const filename = join(root, "cache.json");
  await writeFile(filename, JSON.stringify(Array.from({ length: 10 }, (_, index) => [keyFor(index), entry])));
  const read = t.mock.method(files, "readFile");
  const rename = t.mock.method(files, "rename");
  syncBuiltinESMExports();
  const cache = new TranslationCache(root);
  try {
    assert.equal((await cache.getStats()).memoryEntries, 0);
    for (const index of [3, 2, 1, 0]) assert.deepEqual(await cache.get(keyFor(index)), entry);
    assert.equal(read.mock.callCount(), 1);
    await delay(450);
    assert.equal(rename.mock.callCount(), 0);
    assert.deepEqual(await cache.get(keyFor(4), { recordStats: false }), entry);
    assert.equal(await cache.get(keyFor(99), { recordStats: false }), undefined);
    const stats = await cache.getStats();
    assert.equal(stats.hits, 4);
    assert.equal(stats.misses, 0);
    await cache.flush();
    assert.equal(rename.mock.callCount(), 1);
    assert.deepEqual(await cache.get(keyFor(5)), entry);
    assert.equal(read.mock.callCount(), 2);
  } finally {
    await cache.close();
    read.mock.restore();
    rename.mock.restore();
    syncBuiltinESMExports();
  }
});

test("disk byte budget clips the oldest entries and reports the actual byte size", async (t) => {
  const root = await createTemp(t);
  const cache = new TranslationCache(root);
  const largeEntry = { translatedText: "译".repeat(2 * 1024 * 1024), skipped: false };
  for (const index of [1, 2, 3]) await cache.set(keyFor(index), largeEntry);
  await cache.close();
  const filename = join(root, "cache.json");
  const stats = await cache.getStats();
  assert.equal(stats.diskEntries, 2);
  assert.equal(stats.diskBytes, (await stat(filename)).size);
  assert.ok(stats.diskBytes <= 16 * 1024 * 1024);
  const reloaded = new TranslationCache(root);
  assert.equal(await reloaded.get(keyFor(1)), undefined);
  assert.equal((await reloaded.get(keyFor(2)))?.translatedText.length, largeEntry.translatedText.length);
  assert.equal((await reloaded.get(keyFor(3)))?.translatedText.length, largeEntry.translatedText.length);
  await reloaded.close();
});
