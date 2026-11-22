import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  cacheClearRpc, cacheStatsRpc, compatFoldKeysRpc, compatStatusRpc, credentialClearRpc, credentialSetRpc, credentialStatusRpc,
  translationLookupCacheRpc, translationStreamSubscription, translationTestConnectionRpc, translationTranslateRpc,
} from "./shared/contracts.ts";
import { DEFAULT_TRANSLATION_SETTINGS, translationSettings } from "./shared/settings.ts";
import { TranslationCache } from "./server/cache.ts";
import { handleCompatFoldKeys, readVividCompatStatus } from "./server/compat.ts";
import { CredentialStore } from "./server/credentials.ts";
import { Translator } from "./server/translator.ts";

export default function contribute(server: PluginServerContext) {
  let settings = DEFAULT_TRANSLATION_SETTINGS;
  const cache = new TranslationCache();
  const credentials = new CredentialStore();
  const translator = new Translator({ settings, cache, credentials });
  const registration = server.registerSettings(translationSettings);
  let observedUpdate = false;
  let stopped = false;
  const apply = (state: Awaited<ReturnType<typeof registration.read>>) => {
    if (stopped || state.status !== "ready") return;
    settings = state.values;
    translator.updateSettings(settings);
  };
  const unsubscribe = registration.subscribe((state) => {
    observedUpdate = true;
    apply(state);
  });
  const ready = registration.read().then((state) => {
    if (!observedUpdate) apply(state);
  }).catch(() => {
    // Continue with defaults until a valid settings snapshot arrives.
  });

  server.handle(translationStreamSubscription, async (input, context) => {
    await ready;
    await translator.streamTranslate(input, { push: (event) => context.push(event), signal: context.signal });
  });
  server.handle(translationTranslateRpc, async (input) => {
    await ready;
    return translator.translateOnce(input);
  });
  server.handle(translationLookupCacheRpc, async ({ texts, targetLanguage }) => {
    await ready;
    return { results: await translator.lookupCache(texts, targetLanguage) };
  });
  server.handle(translationTestConnectionRpc, async (overrides) => {
    await ready;
    return translator.testConnection(overrides);
  });
  server.handle(credentialStatusRpc, async ({ apiKeyEnvVar }) => {
    await ready;
    return credentials.getCredentialStatus(apiKeyEnvVar ?? settings.apiKeyEnvVar);
  });
  server.handle(credentialSetRpc, async ({ apiKey, apiKeyEnvVar }) => {
    await ready;
    credentials.setStoredKey(apiKey);
    return credentials.getCredentialStatus(apiKeyEnvVar ?? settings.apiKeyEnvVar);
  });
  server.handle(credentialClearRpc, async ({ apiKeyEnvVar }) => {
    await ready;
    credentials.clearStoredKey();
    return credentials.getCredentialStatus(apiKeyEnvVar ?? settings.apiKeyEnvVar);
  });
  server.handle(cacheStatsRpc, () => cache.getStats());
  server.handle(cacheClearRpc, async () => {
    await cache.clear();
    return cache.getStats();
  });
  server.handle(compatStatusRpc, () => readVividCompatStatus());
  server.handle(compatFoldKeysRpc, ({ agentId }, context) =>
    handleCompatFoldKeys(agentId, context, readVividCompatStatus()));

  return async () => {
    stopped = true;
    const results = await Promise.allSettled([translator.dispose(), Promise.resolve().then(unsubscribe)]);
    if (results.some((result) => result.status === "rejected")) {
      throw new Error("Unable to cleanly release translation plugin resources.");
    }
  };
}
