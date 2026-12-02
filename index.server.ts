import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  cacheClearRpc, cacheStatsRpc, compatFoldKeysRpc, compatStatusRpc, credentialClearRpc, credentialSetRpc, credentialStatusRpc,
  translationLookupCacheRpc, translationStreamSubscription, translationTestConnectionRpc, translationTranslateRpc,
} from "./shared/contracts.ts";
import {
  canonicalCredentialDestination, defaultBaseUrlForProvider, defaultEnvVarForDestination,
  DEFAULT_TRANSLATION_SETTINGS, translationSettings, translationSettingsSchema,
  type ProviderKind,
} from "./shared/settings.ts";
import { TranslationCache } from "./server/cache.ts";
import { handleCompatFoldKeys, readVividCompatStatus } from "./server/compat.ts";
import { CredentialStore } from "./server/credentials.ts";
import { isApprovedSavedEnvVar, Translator } from "./server/translator.ts";

export default function contribute(server: PluginServerContext) {
  let settings = DEFAULT_TRANSLATION_SETTINGS;
  let settingsState: "loading" | "ready" | "failed" = "loading";
  const cache = new TranslationCache();
  const credentials = new CredentialStore();
  const translator = new Translator({ settings, settingsReady: false, cache, credentials });
  const registration = server.registerSettings(translationSettings);
  let observedUpdate = false;
  let stopped = false;
  const apply = (state?: Awaited<ReturnType<typeof registration.read>>) => {
    if (stopped) return;
    const parsed = state?.status === "ready" ? translationSettingsSchema.safeParse(state.values) : undefined;
    if (parsed?.success) settings = parsed.data;
    settingsState = parsed?.success ? "ready" : "failed";
    translator.updateSettings(settings, settingsState === "ready");
  };
  const unsubscribe = registration.subscribe((state) => {
    observedUpdate = true;
    apply(state);
  });
  void Promise.resolve().then(() => registration.read()).then((state) => {
    if (!observedUpdate) apply(state);
  }).catch(() => {
    if (!observedUpdate) apply();
  });

  const credentialTarget = (input: {
    provider?: ProviderKind;
    baseUrl?: string;
    apiKeyEnvVar?: string;
  }) => {
    const provider = input.provider ?? settings.provider;
    const baseUrl = input.baseUrl !== undefined
      ? input.baseUrl
      : input.provider !== undefined && provider !== settings.provider
        ? defaultBaseUrlForProvider(provider)
        : settings.baseUrl;
    const apiKeyEnvVar = input.apiKeyEnvVar ?? settings.apiKeyEnvVar;
    const destination = canonicalCredentialDestination(provider, baseUrl);
    const allowEnv = settingsState === "ready" && isApprovedSavedEnvVar(settings, provider, baseUrl, apiKeyEnvVar);
    const allowEnvProbe = allowEnv || Boolean(
      destination && defaultEnvVarForDestination(provider, baseUrl) === apiKeyEnvVar.trim(),
    );
    return { provider, baseUrl, apiKeyEnvVar, destination, allowEnv, allowEnvProbe };
  };

  server.handle(translationStreamSubscription, async (input, context) => {
    await translator.streamTranslate(input, { push: (event) => context.push(event), signal: context.signal });
  });
  server.handle(translationTranslateRpc, (input) => translator.translateOnce(input));
  server.handle(translationLookupCacheRpc, async ({ texts, targetLanguage, contextHints }) => {
    return { results: await translator.lookupCache(texts, targetLanguage, contextHints) };
  });
  server.handle(translationTestConnectionRpc, (overrides) => translator.testConnection(overrides));
  server.handle(credentialStatusRpc, async ({ apiKeyEnvVar, provider, baseUrl }) => {
    const target = credentialTarget({ apiKeyEnvVar, provider, baseUrl });
    return credentials.getCredentialStatus(target);
  });
  server.handle(credentialSetRpc, async ({ apiKey, apiKeyEnvVar, provider, baseUrl }) => {
    const target = credentialTarget({ apiKeyEnvVar, provider, baseUrl });
    if (!target.destination || target.provider === "google-free") {
      throw new Error("API keys require a valid non-free translation destination.");
    }
    credentials.setStoredKey(target.destination, { provider: target.provider, baseUrl: target.baseUrl }, apiKey);
    return credentials.getCredentialStatus(target);
  });
  server.handle(credentialClearRpc, async ({ apiKeyEnvVar, provider, baseUrl }) => {
    const target = credentialTarget({ apiKeyEnvVar, provider, baseUrl });
    credentials.clearStoredKey(target.destination);
    return credentials.getCredentialStatus(target);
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
