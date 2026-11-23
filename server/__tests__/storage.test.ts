import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { makeCacheKey, TranslationCache, type CacheIdentity } from "../cache.ts";
import { CredentialStore, redactSecrets } from "../credentials.ts";
import { pluginDataDirectory } from "../storage.ts";
import {
  canonicalCredentialDestination, isEnvVarApprovedForDestination,
} from "../../shared/settings.ts";

async function createTemp(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "thinking-translate-storage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("canonicalizes destinations and approves only their matching environment variables", () => {
  const openai = "openai-compatible:https://api.openai.com/v1";
  assert.equal(canonicalCredentialDestination("openai-compatible", "https://api.openai.com/v1/chat/completions///?x=1#hash"), openai);
  assert.equal(canonicalCredentialDestination("anthropic", "https://api.anthropic.com/v1/messages/"), "anthropic:https://api.anthropic.com");
  assert.equal(canonicalCredentialDestination("gemini", "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent"), "gemini:https://generativelanguage.googleapis.com");
  assert.equal(canonicalCredentialDestination("openai-compatible", "https://api.example.test:8443/custom/"), "openai-compatible:https://api.example.test:8443/custom");
  assert.equal(canonicalCredentialDestination("openai-compatible", "ftp://api.example.test/v1"), null);
  assert.equal(canonicalCredentialDestination("openai-compatible", "https://user:password@api.example.test/v1"), null);
  assert.equal(canonicalCredentialDestination("google-free", "not a URL"), "google-free:https://translate.googleapis.com");

  assert.equal(isEnvVarApprovedForDestination({ provider: "openai-compatible", baseUrl: "https://api.openai.com/v1", apiKeyEnvVar: "OPENAI_API_KEY", approvedDestination: "" }), true);
  assert.equal(isEnvVarApprovedForDestination({ provider: "openai-compatible", baseUrl: "https://untrusted.example/v1", apiKeyEnvVar: "OPENAI_API_KEY", approvedDestination: "" }), false);
  assert.equal(isEnvVarApprovedForDestination({ provider: "openai-compatible", baseUrl: "https://untrusted.example/v1", apiKeyEnvVar: "OPENAI_API_KEY", approvedDestination: "openai-compatible:https://untrusted.example/v1" }), true);
  assert.equal(isEnvVarApprovedForDestination({ provider: "openai-compatible", baseUrl: "https://untrusted.example/v1", apiKeyEnvVar: "OPENAI_API_KEY", approvedDestination: "openai-compatible:https://other.example/v1" }), false);
  assert.equal(isEnvVarApprovedForDestination({ provider: "openai-compatible", baseUrl: "http://127.0.0.1:11434/v1", apiKeyEnvVar: "OPENAI_API_KEY", approvedDestination: "" }), false);
  assert.equal(isEnvVarApprovedForDestination({ provider: "google-free", baseUrl: "https://translate.googleapis.com", apiKeyEnvVar: "ANY_KEY", approvedDestination: "google-free:https://translate.googleapis.com" }), false);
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
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(filename)).mode & 0o777, 0o600);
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

  await chmod(filename, 0o644);
  assert.equal(credentials.getStoredKey(destinationA), fakeKey);
  assert.equal((await stat(filename)).mode & 0o777, 0o600);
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

test("redacts raw and encoded secrets, authorization headers, API-key headers, and tokens in URLs", () => {
  const key = "fake + key / value";
  const source = [
    `literal ${key}`,
    `encoded ${encodeURIComponent(key)}`,
    `form ${new URLSearchParams({ q: key })}`,
    'Headers {"Authorization":"Bearer test-auth","x-api-key":"test-other"}',
    "aUtHoRiZaTiOn: Basic fake-basic",
    "x-goog-api-key: fake-gemini",
    "https://example.test/?key=fake-query&x=1",
    "Authorization\" : \"test-auth2\"",
  ].join("\n");
  const result = redactSecrets(source, [key, "test-auth2"]);
  for (const secret of [key, encodeURIComponent(key), "fake+%2B+key+%2F+value", "test-auth", "test-other", "fake-basic", "fake-gemini", "fake-query"]) {
    assert.ok(!result.includes(secret), `unredacted test secret: ${secret}`);
  }
  assert.ok(result.includes("[REDACTED]"));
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
