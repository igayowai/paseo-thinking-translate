import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { makeCacheKey, TranslationCache, type CacheIdentity } from "../cache.ts";
import { CredentialStore, redactSecrets } from "../credentials.ts";
import { pluginDataDirectory } from "../storage.ts";

async function createTemp(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "thinking-translate-storage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("stores credentials privately and prefers the stored key over the environment", async (t) => {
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
  assert.deepEqual(credentials.getCredentialStatus(envVar), {
    hasStoredKey: false,
    maskedHint: "••••5678",
    envVarName: envVar,
    envVarPresent: true,
    effectiveSource: "env",
  });
  const fakeKey = "sk-test-placeholder-1234";
  credentials.setStoredKey(` ${fakeKey} `);
  const filename = join(directory, "secrets.json");
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(filename)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(directory), ["secrets.json"]);
  assert.equal(credentials.resolveApiKey(envVar), fakeKey);
  const status = credentials.getCredentialStatus(envVar);
  assert.equal(status.maskedHint, "sk-••••1234");
  assert.equal(status.effectiveSource, "stored");
  assert.equal(status.envVarPresent, true);
  assert.ok(!JSON.stringify(status).includes(fakeKey));
  assert.throws(() => credentials.setStoredKey("bad\nheader"), /Invalid API key/);
  assert.equal(credentials.getStoredKey(), fakeKey);

  await chmod(filename, 0o644);
  assert.equal(credentials.getStoredKey(), fakeKey);
  assert.equal((await stat(filename)).mode & 0o777, 0o600);
  credentials.setStoredKey("short");
  assert.equal(credentials.getCredentialStatus(envVar).maskedHint, "••••");
  credentials.clearStoredKey();
  credentials.clearStoredKey();
  assert.deepEqual(await readdir(directory), []);
  assert.equal(credentials.resolveApiKey(envVar), process.env[envVar]);
  assert.equal(credentials.resolveApiKey(""), null);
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
