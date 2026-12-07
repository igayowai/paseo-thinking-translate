import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const TARGET_LANGUAGES = [
  "zh-CN",
  "zh-TW",
  "en",
  "ja",
  "ko",
  "fr",
  "de",
  "es",
] as const;

export const TargetLanguageSchema = z.enum(TARGET_LANGUAGES);
export type TargetLanguage = z.infer<typeof TargetLanguageSchema>;

export const TARGET_LANGUAGE_NAMES: Readonly<Record<TargetLanguage, { native: string; english: string }>> = {
  "zh-CN": { native: "简体中文", english: "Simplified Chinese" },
  "zh-TW": { native: "繁體中文", english: "Traditional Chinese" },
  en: { native: "English", english: "English" },
  ja: { native: "日本語", english: "Japanese" },
  ko: { native: "한국어", english: "Korean" },
  fr: { native: "Français", english: "French" },
  de: { native: "Deutsch", english: "German" },
  es: { native: "Español", english: "Spanish" },
};

export const PROVIDER_KINDS = [
  "openai-compatible",
  "azure-translator",
  "anthropic",
  "gemini",
  "google-free",
] as const;

export const ProviderKindSchema = z.enum(PROVIDER_KINDS);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const DISPLAY_MODES = ["translated", "bilingual", "original"] as const;
export const DisplayModeSchema = z.enum(DISPLAY_MODES);
export type DisplayMode = z.infer<typeof DisplayModeSchema>;

export const TRANSLATION_MODES = ["auto", "manual"] as const;
export const TranslationModeSchema = z.enum(TRANSLATION_MODES);
export type TranslationMode = z.infer<typeof TranslationModeSchema>;

export const EXPANSION_MODES = ["auto", "latest", "never", "always"] as const;
export const ExpansionModeSchema = z.enum(EXPANSION_MODES);
export type ExpansionMode = z.infer<typeof ExpansionModeSchema>;

export const STREAM_STYLES = ["paragraph", "complete", "live"] as const;
export const StreamStyleSchema = z.enum(STREAM_STYLES);
export type StreamStyle = z.infer<typeof StreamStyleSchema>;

export interface ProviderPreset {
  readonly id: string;
  readonly label: string;
  readonly provider: ProviderKind;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKeyEnvVar: string;
  readonly requiresApiKey: boolean;
}

const AZURE_BASE_URL = "https://api.cognitive.microsofttranslator.com";
const AZURE_DEFAULT_REGION = "global";
const AZURE_KEY_ENV_VAR = "AZURE_TRANSLATOR_KEY";

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    provider: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    apiKeyEnvVar: "OPENAI_API_KEY",
    requiresApiKey: true,
  },
  {
    id: "azure",
    label: "Azure Translator (Free 2M)",
    provider: "azure-translator",
    baseUrl: AZURE_BASE_URL,
    model: AZURE_DEFAULT_REGION,
    apiKeyEnvVar: AZURE_KEY_ENV_VAR,
    requiresApiKey: true,
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    provider: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-v4-flash",
    apiKeyEnvVar: "DEEPSEEK_API_KEY",
    requiresApiKey: true,
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    provider: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "google/gemini-3.5-flash-lite",
    apiKeyEnvVar: "OPENROUTER_API_KEY",
    requiresApiKey: true,
  },
  {
    id: "siliconflow",
    label: "SiliconFlow (Hunyuan-MT)",
    provider: "openai-compatible",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "tencent/Hunyuan-MT-7B",
    apiKeyEnvVar: "SILICONFLOW_API_KEY",
    requiresApiKey: true,
  },
  {
    id: "ollama",
    label: "Ollama (Local)",
    provider: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5:7b",
    apiKeyEnvVar: "",
    requiresApiKey: false,
  },
  {
    id: "anthropic",
    label: "Anthropic",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    model: "claude-haiku-5-5",
    apiKeyEnvVar: "ANTHROPIC_API_KEY",
    requiresApiKey: true,
  },
  {
    id: "gemini",
    label: "Google Gemini",
    provider: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com",
    model: "gemini-3.5-flash-lite",
    apiKeyEnvVar: "GEMINI_API_KEY",
    requiresApiKey: true,
  },
  {
    id: "google-free",
    label: "Google Translate (Free)",
    provider: "google-free",
    baseUrl: "https://translate.googleapis.com",
    model: "gtx",
    apiKeyEnvVar: "",
    requiresApiKey: false,
  },
] as const;

/**
 * Canonical credential scope for a provider endpoint. The completion path is
 * an implementation detail and must not create a second credential scope.
 */
export function canonicalCredentialDestination(provider: ProviderKind, baseUrl: string): string | null {
  if (provider === "google-free") return "google-free:https://translate.googleapis.com";
  if (provider === "azure-translator") {
    const endpoint = resolveAzureTranslatorEndpoint(baseUrl);
    return endpoint ? "azure-translator:" + endpoint.url.origin + endpoint.credentialPath : null;
  }
  const url = parseEndpointUrl(baseUrl);
  if (!url) return null;
  let pathname = url.pathname.replace(/\/+$/, "");
  if (provider === "openai-compatible") pathname = pathname.replace(/\/chat\/completions$/i, "");
  if (provider === "anthropic") pathname = pathname.replace(/\/v1(?:\/messages)?$/i, "");
  if (provider === "gemini") pathname = pathname.replace(/\/v1beta(?:\/models\/[^/]+(?::streamGenerateContent)?)?$/i, "");
  pathname = pathname.replace(/\/+$/, "");
  return `${provider}:${url.origin}${pathname}`;
}

export function defaultEnvVarForDestination(provider: ProviderKind, baseUrl: string): string | null {
  const destination = canonicalCredentialDestination(provider, baseUrl);
  if (!destination) return null;
  return PROVIDER_PRESETS.find(
    (preset) => preset.apiKeyEnvVar && canonicalCredentialDestination(preset.provider, preset.baseUrl) === destination,
  )?.apiKeyEnvVar ?? null;
}

export function isEnvVarApprovedForDestination(input: {
  provider: ProviderKind;
  baseUrl: string;
  apiKeyEnvVar: string;
  approvedDestination: string;
  approvedEnvVarName?: string;
}): boolean {
  const destination = canonicalCredentialDestination(input.provider, input.baseUrl);
  const envVar = input.apiKeyEnvVar.trim();
  if (!destination || !envVar || input.provider === "google-free") return false;
  const approvedDestination = input.approvedDestination.trim();
  const approvedEnvVarName = input.approvedEnvVarName?.trim();
  return approvedDestination
    ? approvedDestination === destination && (!approvedEnvVarName || approvedEnvVarName === envVar)
    : defaultEnvVarForDestination(input.provider, input.baseUrl) === envVar;
}

export function defaultBaseUrlForProvider(provider: ProviderKind): string {
  switch (provider) {
    case "azure-translator":
      return AZURE_BASE_URL;
    case "openai-compatible":
      return "https://api.openai.com/v1";
    case "anthropic":
      return "https://api.anthropic.com";
    case "gemini":
      return "https://generativelanguage.googleapis.com";
    case "google-free":
      return "https://translate.googleapis.com";
  }
}

export function defaultModelForProvider(provider: ProviderKind): string {
  switch (provider) {
    case "azure-translator":
      return AZURE_DEFAULT_REGION;
    case "openai-compatible":
      return "gpt-4.1-mini";
    case "anthropic":
      return "claude-haiku-5-5";
    case "gemini":
      return "gemini-3.5-flash-lite";
    case "google-free":
      return "gtx";
  }
}

function parseEndpointUrl(input: string): URL | null {
  try {
    const url = new URL(input.trim());
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

export function isValidEndpointUrl(url: string): boolean {
  return parseEndpointUrl(url) !== null;
}

export function isLocalEndpointUrl(url: string): boolean {
  const endpoint = parseEndpointUrl(url);
  return endpoint !== null && isLoopbackHost(endpoint);
}

function isLoopbackHost(url: URL): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname.toLowerCase());
}

export function resolveAzureTranslatorEndpoint(baseUrl: string): { url: URL; credentialPath: string } | null {
  const url = parseEndpointUrl(baseUrl);
  if (!url || (url.protocol !== "https:" && !isLoopbackHost(url))) return null;
  const path = url.pathname.replace(/\/+$/, "").replace(/\/translate$/i, "").replace(/\/+$/, "");
  const resourceHost = url.hostname.endsWith(".cognitiveservices.azure.com");
  const hasVersionPath = /\/translator\/text\/v3\.0(?:\/|$)/i;
  const versionPath = "/translator/text/v3.0";
  const unversionedPath = path.replace(/\/translator\/text\/v3\.0$/i, "");
  const credentialPath = resourceHost && !hasVersionPath.test(unversionedPath) ? unversionedPath : path;
  const servicePath = resourceHost && !hasVersionPath.test(credentialPath) ? credentialPath + versionPath : credentialPath;
  url.pathname = servicePath + "/translate";
  url.hash = "";
  return { url, credentialPath };
}

export function isHunyuanMtModel(model: string): boolean {
  return /(?:^|\/)hunyuan-mt/i.test(model.trim());
}

export function providerUsesContextHint(provider: ProviderKind, model: string): boolean {
  return provider !== "google-free" && provider !== "azure-translator" && !isHunyuanMtModel(model);
}

export function normalizeCacheBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  try {
    const url = new URL(trimmed);
    return `${url.origin.toLowerCase()}${url.pathname.replace(/\/+$/, "")}${url.search}`;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

export function computeTranslationProfileFingerprint(input: {
  targetLanguage: TargetLanguage;
  provider: ProviderKind;
  baseUrl: string;
  model: string;
  customPrompt: string;
  skipSameLanguage: boolean;
}): string {
  return JSON.stringify([
    input.targetLanguage, input.provider, normalizeCacheBaseUrl(input.baseUrl),
    input.model, input.customPrompt, input.skipSameLanguage,
  ]);
}

export const translationSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  mode: TranslationModeSchema.default("auto"),
  targetLanguage: TargetLanguageSchema.default("zh-CN"),
  displayMode: DisplayModeSchema.default("translated"),
  expansionMode: ExpansionModeSchema.default("auto"),
  defaultCollapsed: z.boolean().default(false),
  expandWhileStreaming: z.boolean().default(true),
  translateCollapsed: z.boolean().default(false),
  respectVividFold: z.boolean().default(true),
  skipSameLanguage: z.boolean().default(true),
  streamStyle: StreamStyleSchema.default("paragraph"),
  streamWhileThinking: z.boolean().default(true),
  streamDebounceMs: z.number().int().min(200).max(5000).default(1000),
  showComposerToggle: z.boolean().default(true),
  provider: ProviderKindSchema.default("openai-compatible"),
  baseUrl: z.string().trim().max(512).default("https://api.openai.com/v1"),
  model: z.string().trim().max(256).default("gpt-4.1-mini"),
  apiKeyEnvVar: z.string().trim().max(128).default("OPENAI_API_KEY"),
  apiKeyEnvVarDestination: z.string().trim().max(512).default(""),
  apiKeyEnvVarApprovedName: z.string().trim().max(128).default(""),
  customPrompt: z.string().max(2000).default(""),
  timeoutMs: z.number().int().min(3000).max(120000).default(30000),
  maxConcurrency: z.number().int().min(1).max(8).default(3),
  cacheEnabled: z.boolean().default(true),
});

export type TranslationSettingsValues = z.output<typeof translationSettingsSchema>;

export const translationSettings = defineSettings({
  id: "translation",
  scope: "host",
  version: 1,
  schema: translationSettingsSchema,
});

export const DEFAULT_TRANSLATION_SETTINGS: TranslationSettingsValues =
  translationSettingsSchema.parse({});

export function parseTranslationSettings(raw: unknown): TranslationSettingsValues {
  const parsed = translationSettingsSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : DEFAULT_TRANSLATION_SETTINGS;
}
