import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { ProviderKindSchema, TargetLanguageSchema } from "./settings.ts";

export const THINKING_TRANSLATE_KIND = "thinking-translate" as const;
export const THINKING_TRANSLATE_VERSION = 1 as const;

export const thinkingTranslateItemSchema = z.object({
  text: z.string(),
  phase: z.enum(["streaming", "complete"]),
});

export type ThinkingTranslateItemData = z.output<typeof thinkingTranslateItemSchema>;

export const TranslationErrorCodeSchema = z.enum([
  "not_configured",
  "disabled",
  "auth_failed",
  "rate_limited",
  "network_error",
  "timeout",
  "upstream_error",
  "aborted",
  "invalid_request",
]);
export type TranslationErrorCode = z.infer<typeof TranslationErrorCodeSchema>;

export const TranslationSkipReasonSchema = z.enum(["same_language", "empty"]);
export type TranslationSkipReason = z.infer<typeof TranslationSkipReasonSchema>;

export const translationRequestInputSchema = z.object({
  text: z.string().min(1).max(100_000),
  targetLanguage: TargetLanguageSchema.optional(),
  forceRefresh: z.boolean().optional(),
  contextHint: z.string().max(1000).optional(),
  segmentKey: z.string().max(128).optional(),
  streamDeltas: z.boolean().optional(),
});
export type TranslationRequestInput = z.infer<typeof translationRequestInputSchema>;

export const translationStreamEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("started"),
    fromCache: z.boolean(),
  }),
  z.object({
    type: z.literal("delta"),
    delta: z.string(),
    fullText: z.string(),
  }),
  z.object({
    type: z.literal("done"),
    translatedText: z.string(),
    skipped: z.boolean(),
    skipReason: TranslationSkipReasonSchema.optional(),
    fromCache: z.boolean(),
    detectedLanguage: z.string().optional(),
    latencyMs: z.number().nonnegative(),
    provider: ProviderKindSchema,
    model: z.string(),
    configFingerprint: z.string().optional(),
    complete: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("error"),
    code: TranslationErrorCodeSchema,
    message: z.string(),
    retryable: z.boolean(),
    statusCode: z.number().int().optional(),
  }),
]);
export type TranslationStreamEvent = z.infer<typeof translationStreamEventSchema>;

export const translationStreamSubscription = defineSubscription({
  name: "translation.stream",
  input: translationRequestInputSchema,
  event: translationStreamEventSchema,
});

export const translationTranslateOutputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    translatedText: z.string(),
    skipped: z.boolean(),
    skipReason: TranslationSkipReasonSchema.optional(),
    fromCache: z.boolean(),
    detectedLanguage: z.string().optional(),
    latencyMs: z.number().nonnegative(),
    provider: ProviderKindSchema,
    model: z.string(),
    configFingerprint: z.string().optional(),
    complete: z.boolean().optional(),
  }),
  z.object({
    ok: z.literal(false),
    code: TranslationErrorCodeSchema,
    message: z.string(),
    retryable: z.boolean(),
    statusCode: z.number().int().optional(),
  }),
]);
export type TranslationTranslateOutput = z.infer<typeof translationTranslateOutputSchema>;

export const translationTranslateRpc = defineRpc({
  name: "translation.translate",
  input: translationRequestInputSchema,
  output: translationTranslateOutputSchema,
});

export const cacheLookupItemSchema = z.discriminatedUnion("hit", [
  z.object({
    hit: z.literal(true),
    translatedText: z.string(),
    skipped: z.boolean(),
    detectedLanguage: z.string().optional(),
    skipReason: TranslationSkipReasonSchema.optional(),
  }),
  z.object({
    hit: z.literal(false),
  }),
]);

export const translationLookupCacheRpc = defineRpc({
  name: "translation.lookup_cache",
  input: z.object({
    texts: z.array(z.string().min(1).max(100_000)).max(64),
    targetLanguage: TargetLanguageSchema.optional(),
    contextHints: z.array(z.string().max(1000).nullable()).max(64).optional(),
  }),
  output: z.object({
    results: z.array(cacheLookupItemSchema),
  }),
});

export const translationTestConnectionOutputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    provider: ProviderKindSchema,
    model: z.string(),
    latencyMs: z.number().nonnegative(),
    sampleInput: z.string(),
    sampleOutput: z.string(),
  }),
  z.object({
    ok: z.literal(false),
    provider: ProviderKindSchema,
    model: z.string(),
    latencyMs: z.number().nonnegative(),
    code: TranslationErrorCodeSchema,
    message: z.string(),
    statusCode: z.number().int().optional(),
  }),
]);
export type TranslationTestConnectionOutput = z.infer<
  typeof translationTestConnectionOutputSchema
>;

export const translationTestConnectionRpc = defineRpc({
  name: "translation.test_connection",
  input: z.object({
    provider: ProviderKindSchema.optional(),
    baseUrl: z.string().trim().max(512).optional(),
    model: z.string().trim().max(256).optional(),
    apiKeyEnvVar: z.string().trim().max(128).optional(),
    apiKey: z.string().trim().min(1).max(512).optional(),
    targetLanguage: TargetLanguageSchema.optional(),
    timeoutMs: z.number().int().min(1000).max(60000).optional(),
  }),
  output: translationTestConnectionOutputSchema,
});

export const CredentialStatusSchema = z.object({
  destination: z.string().nullable(),
  hasStoredKey: z.boolean(),
  maskedHint: z.string().nullable(),
  envVarName: z.string().nullable(),
  envVarPresent: z.boolean(),
  envVarApproved: z.boolean(),
  effectiveSource: z.enum(["stored", "env", "none"]),
  keyRequired: z.boolean().optional(),
});
export type CredentialStatus = z.infer<typeof CredentialStatusSchema>;

export const credentialStatusRpc = defineRpc({
  name: "credential.status",
  input: z.object({
    apiKeyEnvVar: z.string().trim().max(128).optional(),
    provider: ProviderKindSchema.optional(),
    baseUrl: z.string().trim().max(512).optional(),
  }),
  output: CredentialStatusSchema,
});

export const credentialSetRpc = defineRpc({
  name: "credential.set",
  input: z.object({
    apiKey: z.string().trim().min(1).max(512),
    apiKeyEnvVar: z.string().trim().max(128).optional(),
    provider: ProviderKindSchema.optional(),
    baseUrl: z.string().trim().max(512).optional(),
  }),
  output: CredentialStatusSchema,
});

export const credentialClearRpc = defineRpc({
  name: "credential.clear",
  input: z.object({
    apiKeyEnvVar: z.string().trim().max(128).optional(),
    provider: ProviderKindSchema.optional(),
    baseUrl: z.string().trim().max(512).optional(),
  }),
  output: CredentialStatusSchema,
});

export const CacheStatsSchema = z.object({
  memoryEntries: z.number().int().nonnegative(),
  diskEntries: z.number().int().nonnegative(),
  hits: z.number().int().nonnegative(),
  misses: z.number().int().nonnegative(),
  diskBytes: z.number().int().nonnegative(),
});
export type CacheStats = z.infer<typeof CacheStatsSchema>;

export const cacheStatsRpc = defineRpc({
  name: "cache.stats",
  input: z.object({}),
  output: CacheStatsSchema,
});

export const cacheClearRpc = defineRpc({
  name: "cache.clear",
  input: z.object({}),
  output: CacheStatsSchema,
});

export const VividCompatStatusSchema = z.object({
  vividInstalled: z.boolean(),
  vividFoldEnabled: z.boolean(),
  vividTakeoverScope: z.enum(["all", "reasoning", "off"]).nullable(),
  vividThinkingExpansion: z.enum(["latest", "never", "always"]).nullable(),
});
export type VividCompatStatus = z.infer<typeof VividCompatStatusSchema>;

export const compatStatusRpc = defineRpc({
  name: "compat.status",
  input: z.object({}),
  output: VividCompatStatusSchema,
});

export const compatFoldKeysRpc = defineRpc({
  name: "compat.fold_keys",
  input: z.object({
    agentId: z.string().min(1).max(256),
  }),
  output: z.object({
    foldedKeys: z.array(z.string()),
    agentRunning: z.boolean().nullable(),
  }),
});
