import {
  useRpc,
  useSettings,
  useTranslation,
  type PluginSurfaceProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  cacheClearRpc,
  cacheStatsRpc,
  credentialClearRpc,
  credentialSetRpc,
  credentialStatusRpc,
  translationTestConnectionRpc,
  type CacheStats,
  type CredentialStatus,
  type TranslationTestConnectionOutput,
} from "../shared/contracts.ts";
import {
  canonicalCredentialDestination,
  defaultBaseUrlForProvider,
  defaultModelForProvider,
  isEnvVarApprovedForDestination,
  PROVIDER_PRESETS,
  TARGET_LANGUAGES,
  TARGET_LANGUAGE_NAMES,
  translationSettings,
  type DisplayMode,
  type ExpansionMode,
  type ProviderKind,
  type ProviderPreset,
  type StreamStyle,
  type TargetLanguage,
  type TranslationMode,
  type TranslationSettingsValues,
} from "../shared/settings.ts";
import { messages } from "./messages.ts";
import { useClientRuntime, useRuntimeVividCompatStatus } from "./runtime-context.tsx";
import {
  areProviderDraftsEqual,
  buildProviderDraft,
  computeCacheHitRate,
  formatBytes,
  resolveApiKeyEnvVarForEndpointChange,
  resolveCredentialKeyRequired,
  resolveEffectiveStreamStyle,
  type ProviderDraft,
} from "./translation-plan.ts";

type TranslationSchema = typeof translationSettings.schema;
type ReadySettings = Extract<SettingsState<TranslationSchema>, { status: "ready" }>;

type NullableCredentialStatus = CredentialStatus | null;
type NullableCacheStats = CacheStats | null;
type NullableTestResult = TranslationTestConnectionOutput | null;
type NullableInputHandle = SettingsInputHandle | null;
type NullableString = string | null;

const DEBOUNCE_PRESETS = ["300", "500", "700", "1000", "1500", "2000"] as const;

function parseTimeoutMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(num) || num < 3000 || num > 120000) return null;
  return num;
}

function ReadySettingsContent({
  settings,
  theme,
  layout,
}: {
  readonly settings: ReadySettings;
  readonly theme: PluginSurfaceProps["theme"];
  readonly layout: PluginSurfaceProps["layout"];
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const runtime = useClientRuntime();
  const vividStatus = useRuntimeVividCompatStatus();

  const fetchCredentialStatus = useRpc(credentialStatusRpc);
  const saveCredential = useRpc(credentialSetRpc);
  const clearCredential = useRpc(credentialClearRpc);
  const testConnection = useRpc(translationTestConnectionRpc);
  const fetchCacheStats = useRpc(cacheStatsRpc);
  const clearCache = useRpc(cacheClearRpc);

  // Sync saved settings back into this host's isolated client store immediately
  useEffect(() => {
    runtime.settingsStore.syncSettingsSnapshot(settings.values, settings.revision);
  }, [runtime.settingsStore, settings.values, settings.revision]);

  // Provider draft state with baseline tracking so external updates sync cleanly without
  // false dirty detection, while in-progress user edits are preserved across revisions.
  const [draft, setDraft] = useState<ProviderDraft>(() => buildProviderDraft(settings.values));
  const [baselineDraft, setBaselineDraft] = useState<ProviderDraft>(() =>
    buildProviderDraft(settings.values),
  );
  const syncedRevisionRef = useRef(settings.revision);
  const [baseUrlError, setBaseUrlError] = useState<NullableString>(null);
  const [timeoutError, setTimeoutError] = useState<NullableString>(null);

  const baseUrlRef = useRef<NullableInputHandle>(null);
  const modelRef = useRef<NullableInputHandle>(null);
  const apiKeyEnvVarRef = useRef<NullableInputHandle>(null);
  const timeoutRef = useRef<NullableInputHandle>(null);
  const customPromptRef = useRef<NullableInputHandle>(null);
  const apiKeyInputRef = useRef<NullableInputHandle>(null);

  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const apiKeyDraftDestinationRef = useRef<NullableString>(null);
  const [apiKeyError, setApiKeyError] = useState<NullableString>(null);
  const [credStatus, setCredStatus] = useState<NullableCredentialStatus>(null);
  const [credBusy, setCredBusy] = useState(false);
  const credRequestIdRef = useRef(0);
  const credActionSeqRef = useRef(0);

  const [testResult, setTestResult] = useState<NullableTestResult>(null);
  const [testing, setTesting] = useState(false);
  const testSeqRef = useRef(0);

  const [cacheStats, setCacheStats] = useState<NullableCacheStats>(null);
  const [cacheBusy, setCacheBusy] = useState(false);

  const effectiveDraftBaseUrl =
    draft.baseUrl.trim() || defaultBaseUrlForProvider(draft.provider);
  const draftDestination = useMemo(
    () => canonicalCredentialDestination(draft.provider, effectiveDraftBaseUrl),
    [draft.provider, effectiveDraftBaseUrl],
  );
  const draftDestinationRef = useRef<NullableString>(draftDestination);
  draftDestinationRef.current = draftDestination;
  const prevDestinationRef = useRef<NullableString>(draftDestination);

  const savedEffectiveBaseUrl =
    settings.values.baseUrl.trim() || defaultBaseUrlForProvider(settings.values.provider);
  const savedDestination = useMemo(
    () => canonicalCredentialDestination(settings.values.provider, savedEffectiveBaseUrl),
    [settings.values.provider, savedEffectiveBaseUrl],
  );
  const isUnsavedDestination = draftDestination !== savedDestination;

  const isDraftDirty = useMemo(
    () => !areProviderDraftsEqual(draft, baselineDraft),
    [draft, baselineDraft],
  );

  const needsEnvApprovalSave = useMemo(() => {
    const envVar = draft.apiKeyEnvVar.trim();
    if (!envVar || !draftDestination || draft.provider === "google-free") {
      return false;
    }
    return !isEnvVarApprovedForDestination({
      provider: draft.provider,
      baseUrl: effectiveDraftBaseUrl,
      apiKeyEnvVar: envVar,
      approvedDestination: settings.values.apiKeyEnvVarDestination,
      approvedEnvVarName: settings.values.apiKeyEnvVarApprovedName,
    });
  }, [
    draft.apiKeyEnvVar,
    draft.provider,
    draftDestination,
    effectiveDraftBaseUrl,
    settings.values.apiKeyEnvVarDestination,
    settings.values.apiKeyEnvVarApprovedName,
  ]);

  const replaceDraftInputs = useCallback((next: ProviderDraft) => {
    baseUrlRef.current?.replaceText(next.baseUrl);
    modelRef.current?.replaceText(next.model);
    apiKeyEnvVarRef.current?.replaceText(next.apiKeyEnvVar);
    timeoutRef.current?.replaceText(next.timeoutMsText);
    customPromptRef.current?.replaceText(next.customPrompt);
  }, []);

  // Strictly bind unsaved API key drafts and in-flight credential/test actions to draftDestination.
  useEffect(() => {
    if (prevDestinationRef.current === draftDestination) return;
    prevDestinationRef.current = draftDestination;
    credActionSeqRef.current += 1;
    testSeqRef.current += 1;
    setApiKeyDraft("");
    apiKeyDraftDestinationRef.current = null;
    apiKeyInputRef.current?.replaceText("");
    setApiKeyError(null);
    setTestResult(null);
    setCredBusy(false);
    setTesting(false);
  }, [draftDestination]);

  // Keep clean drafts synchronized when external settings revisions arrive without
  // clobbering unsaved provider edits.
  useEffect(() => {
    if (settings.revision === syncedRevisionRef.current) return;
    syncedRevisionRef.current = settings.revision;
    if (!isDraftDirty) {
      const next = buildProviderDraft(settings.values);
      setBaselineDraft(next);
      if (!areProviderDraftsEqual(draft, next)) {
        setDraft(next);
        replaceDraftInputs(next);
      }
    }
  }, [isDraftDirty, draft, settings.revision, settings.values, replaceDraftInputs]);

  const saveImmediate = useCallback(
    async (patch: Partial<TranslationSettingsValues>) => {
      const nextValues: TranslationSettingsValues = {
        ...settings.values,
        ...patch,
      };
      const ok = await settings.save(nextValues, settings.revision);
      if (!ok) {
        toast.error(
          t("settings.saveFailedToast", {
            error: settings.saveError ?? t("settings.saveFailedFallback"),
          }),
        );
      }
    },
    [settings, toast, t],
  );

  const loadCredentialStatus = useCallback(
    async (input: {
      readonly provider: ProviderKind;
      readonly baseUrl: string;
      readonly apiKeyEnvVar: string;
    }) => {
      const requestId = credRequestIdRef.current + 1;
      credRequestIdRef.current = requestId;
      const requestDestination = canonicalCredentialDestination(input.provider, input.baseUrl);
      try {
        const result = await fetchCredentialStatus({
          provider: input.provider,
          baseUrl: input.baseUrl,
          apiKeyEnvVar: input.apiKeyEnvVar.trim(),
        });
        if (
          credRequestIdRef.current === requestId &&
          draftDestinationRef.current === requestDestination
        ) {
          setCredStatus(result);
        }
      } catch {
        if (
          credRequestIdRef.current === requestId &&
          draftDestinationRef.current === requestDestination
        ) {
          setCredStatus(null);
        }
      }
    },
    [fetchCredentialStatus],
  );

  useEffect(() => {
    void loadCredentialStatus({
      provider: draft.provider,
      baseUrl: effectiveDraftBaseUrl,
      apiKeyEnvVar: draft.apiKeyEnvVar,
    });
  }, [
    loadCredentialStatus,
    draft.provider,
    effectiveDraftBaseUrl,
    draft.apiKeyEnvVar,
    settings.revision,
  ]);

  const loadCacheStats = useCallback(async () => {
    setCacheBusy(true);
    try {
      const stats = await fetchCacheStats({});
      setCacheStats(stats);
    } catch {
      // Non-fatal: keep previous stats if any
    } finally {
      setCacheBusy(false);
    }
  }, [fetchCacheStats]);

  useEffect(() => {
    void loadCacheStats();
  }, [loadCacheStats]);

  const applyPreset = useCallback(
    (preset: ProviderPreset) => {
      const next: ProviderDraft = {
        ...draft,
        provider: preset.provider,
        baseUrl: preset.baseUrl,
        model: preset.model,
        apiKeyEnvVar: preset.apiKeyEnvVar,
      };
      setDraft(next);
      setBaseUrlError(null);
      setTestResult(null);
      baseUrlRef.current?.replaceText(preset.baseUrl);
      modelRef.current?.replaceText(preset.model);
      apiKeyEnvVarRef.current?.replaceText(preset.apiKeyEnvVar);
      toast.show(t("settings.provider.presetAppliedToast", { preset: preset.label }), {
        variant: "info",
      });
    },
    [draft, toast, t],
  );

  const handleProviderChange = useCallback(
    (nextProvider: ProviderKind) => {
      const prevDefaultUrl = defaultBaseUrlForProvider(draft.provider);
      const prevDefaultModel = defaultModelForProvider(draft.provider);
      const changesRegionField = (draft.provider === "azure-translator") !== (nextProvider === "azure-translator");
      const nextUrl =
        !draft.baseUrl.trim() || draft.baseUrl.trim() === prevDefaultUrl
          ? defaultBaseUrlForProvider(nextProvider)
          : draft.baseUrl;
      const nextModel =
        changesRegionField || !draft.model.trim() || draft.model.trim() === prevDefaultModel
          ? defaultModelForProvider(nextProvider)
          : draft.model;
      const nextEnvVar = resolveApiKeyEnvVarForEndpointChange({
        currentEnvVar: draft.apiKeyEnvVar,
        nextProvider,
        nextBaseUrl: nextUrl,
        fillPresetDefault: true,
      });
      setDraft((current) => ({
        ...current,
        provider: nextProvider,
        baseUrl: nextUrl,
        model: nextModel,
        apiKeyEnvVar: nextEnvVar,
      }));
      baseUrlRef.current?.replaceText(nextUrl);
      modelRef.current?.replaceText(nextModel);
      if (nextEnvVar !== draft.apiKeyEnvVar) {
        apiKeyEnvVarRef.current?.replaceText(nextEnvVar);
      }
      setBaseUrlError(null);
      setApiKeyError(null);
      setTestResult(null);
    },
    [draft.provider, draft.baseUrl, draft.model, draft.apiKeyEnvVar],
  );

  const handleBaseUrlChange = useCallback(
    (baseUrl: string) => {
      const nextEnvVar = resolveApiKeyEnvVarForEndpointChange({
        currentEnvVar: draft.apiKeyEnvVar,
        nextProvider: draft.provider,
        nextBaseUrl: baseUrl,
        fillPresetDefault: false,
      });
      if (nextEnvVar !== draft.apiKeyEnvVar) {
        apiKeyEnvVarRef.current?.replaceText(nextEnvVar);
      }
      setDraft((current) => ({
        ...current,
        baseUrl,
        apiKeyEnvVar: nextEnvVar,
      }));
      setBaseUrlError(null);
      setApiKeyError(null);
      setTestResult(null);
    },
    [draft.apiKeyEnvVar, draft.provider],
  );

  const handleSaveProviderConfig = useCallback(async () => {
    const parsedTimeout = parseTimeoutMs(draft.timeoutMsText);
    if (parsedTimeout === null) {
      setTimeoutError(t("settings.provider.timeoutMsInvalid"));
      return;
    }
    setTimeoutError(null);

    const nextBaseUrl = draft.baseUrl.trim() || defaultBaseUrlForProvider(draft.provider);
    const nextDestination = canonicalCredentialDestination(draft.provider, nextBaseUrl);
    if (!nextDestination) {
      setBaseUrlError(t(draft.provider === "azure-translator" ? "settings.provider.azureBaseUrlInvalid" : "settings.provider.baseUrlInvalid"));
      return;
    }
    setBaseUrlError(null);

    const nextEnvVar = draft.apiKeyEnvVar.trim();
    const nextModel = draft.model.trim() || defaultModelForProvider(draft.provider);

    const nextValues: TranslationSettingsValues = {
      ...settings.values,
      provider: draft.provider,
      baseUrl: nextBaseUrl,
      model: nextModel,
      apiKeyEnvVar: nextEnvVar,
      apiKeyEnvVarDestination: nextEnvVar ? nextDestination : "",
      apiKeyEnvVarApprovedName: nextEnvVar,
      timeoutMs: parsedTimeout,
      customPrompt: draft.customPrompt,
    };

    const ok = await settings.save(nextValues, settings.revision);
    if (ok) {
      const savedDraft = buildProviderDraft(nextValues);
      setDraft(savedDraft);
      setBaselineDraft(savedDraft);
      toast.show(t("settings.savedToast"), { variant: "success" });
      void loadCredentialStatus({
        provider: draft.provider,
        baseUrl: nextBaseUrl,
        apiKeyEnvVar: nextEnvVar,
      });
    } else {
      toast.error(
        t("settings.saveFailedToast", {
          error: settings.saveError ?? t("settings.saveFailedFallback"),
        }),
      );
    }
  }, [draft, settings, toast, t, loadCredentialStatus]);

  const handleDiscardProviderConfig = useCallback(() => {
    const reset = buildProviderDraft(settings.values);
    credActionSeqRef.current += 1;
    testSeqRef.current += 1;
    setDraft(reset);
    setBaselineDraft(reset);
    syncedRevisionRef.current = settings.revision;
    setBaseUrlError(null);
    setTimeoutError(null);
    setApiKeyDraft("");
    apiKeyDraftDestinationRef.current = null;
    apiKeyInputRef.current?.replaceText("");
    setApiKeyError(null);
    setTestResult(null);
    setCredBusy(false);
    setTesting(false);
    replaceDraftInputs(reset);
    toast.show(t("settings.discardedToast"), { variant: "info" });
  }, [settings.values, settings.revision, replaceDraftInputs, toast, t]);

  const handleSaveApiKey = useCallback(async () => {
    if (draft.provider === "google-free" || !draftDestination) {
      setApiKeyError(t("settings.provider.credentialDestinationInvalid"));
      return;
    }
    const trimmed = apiKeyDraft.trim();
    if (!trimmed || apiKeyDraftDestinationRef.current !== draftDestination) {
      if (apiKeyDraftDestinationRef.current !== draftDestination) {
        setApiKeyDraft("");
        apiKeyDraftDestinationRef.current = null;
        apiKeyInputRef.current?.replaceText("");
      }
      setApiKeyError(t("settings.provider.credentialEmptyError"));
      return;
    }

    const requestDestination = draftDestination;
    const seq = credActionSeqRef.current + 1;
    credActionSeqRef.current = seq;
    setApiKeyError(null);
    setCredBusy(true);

    try {
      const updated = await saveCredential({
        apiKey: trimmed,
        provider: draft.provider,
        baseUrl: effectiveDraftBaseUrl,
        apiKeyEnvVar: draft.apiKeyEnvVar.trim(),
      });
      if (draftDestinationRef.current !== requestDestination || credActionSeqRef.current !== seq) {
        return;
      }
      setCredStatus(updated);
      setApiKeyDraft("");
      apiKeyDraftDestinationRef.current = null;
      apiKeyInputRef.current?.replaceText("");
      toast.show(t("settings.provider.credentialSavedToast"), { variant: "success" });
    } catch (err) {
      if (draftDestinationRef.current !== requestDestination || credActionSeqRef.current !== seq) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      setApiKeyError(message);
      toast.error(message);
    } finally {
      if (credActionSeqRef.current === seq) {
        setCredBusy(false);
      }
    }
  }, [
    apiKeyDraft,
    draft.provider,
    draft.apiKeyEnvVar,
    draftDestination,
    effectiveDraftBaseUrl,
    saveCredential,
    toast,
    t,
  ]);

  const handleClearApiKey = useCallback(async () => {
    const requestDestination = draftDestination;
    const seq = credActionSeqRef.current + 1;
    credActionSeqRef.current = seq;
    setCredBusy(true);

    try {
      const updated = await clearCredential({
        provider: draft.provider,
        baseUrl: effectiveDraftBaseUrl,
        apiKeyEnvVar: draft.apiKeyEnvVar.trim(),
      });
      if (draftDestinationRef.current !== requestDestination || credActionSeqRef.current !== seq) {
        return;
      }
      setCredStatus(updated);
      toast.show(t("settings.provider.credentialClearedToast"), { variant: "info" });
    } catch (err) {
      if (draftDestinationRef.current !== requestDestination || credActionSeqRef.current !== seq) {
        return;
      }
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      if (credActionSeqRef.current === seq) {
        setCredBusy(false);
      }
    }
  }, [
    clearCredential,
    draft.provider,
    draftDestination,
    effectiveDraftBaseUrl,
    draft.apiKeyEnvVar,
    toast,
    t,
  ]);

  const handleTestConnection = useCallback(async () => {
    const parsedTimeout = parseTimeoutMs(draft.timeoutMsText);
    if (parsedTimeout === null) {
      setTimeoutError(t("settings.provider.timeoutMsInvalid"));
      return;
    }
    setTimeoutError(null);

    const requestDestination = draftDestination;
    if (!requestDestination) {
      setBaseUrlError(t(draft.provider === "azure-translator" ? "settings.provider.azureBaseUrlInvalid" : "settings.provider.baseUrlInvalid"));
      return;
    }
    setBaseUrlError(null);
    const seq = testSeqRef.current + 1;
    testSeqRef.current = seq;
    setTesting(true);
    setTestResult(null);
    const rawTrimmedApiKey = apiKeyDraft.trim();
    const trimmedApiKey =
      rawTrimmedApiKey && apiKeyDraftDestinationRef.current === draftDestination
        ? rawTrimmedApiKey
        : "";

    try {
      const result = await testConnection({
        provider: draft.provider,
        baseUrl: effectiveDraftBaseUrl,
        model: draft.model.trim() || defaultModelForProvider(draft.provider),
        apiKeyEnvVar: draft.apiKeyEnvVar.trim(),
        ...(trimmedApiKey ? { apiKey: trimmedApiKey } : {}),
        targetLanguage: settings.values.targetLanguage,
        timeoutMs: Math.min(60000, Math.max(1000, parsedTimeout)),
      });
      if (draftDestinationRef.current !== requestDestination || testSeqRef.current !== seq) {
        return;
      }
      setTestResult(result);
    } catch (err) {
      if (draftDestinationRef.current !== requestDestination || testSeqRef.current !== seq) {
        return;
      }
      setTestResult({
        ok: false,
        provider: draft.provider,
        model: draft.model.trim() || defaultModelForProvider(draft.provider),
        latencyMs: 0,
        code: "network_error",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (testSeqRef.current === seq) {
        setTesting(false);
      }
    }
  }, [
    draft,
    draftDestination,
    apiKeyDraft,
    effectiveDraftBaseUrl,
    settings.values.targetLanguage,
    testConnection,
    t,
  ]);

  const handleClearCache = useCallback(async () => {
    setCacheBusy(true);
    try {
      const stats = await clearCache({});
      runtime.settingsStore.clientSegmentCache.clear();
      setCacheStats(stats);
      toast.show(t("settings.cache.clearedToast"), { variant: "success" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setCacheBusy(false);
    }
  }, [clearCache, runtime.settingsStore.clientSegmentCache, toast, t]);

  const modeOptions = useMemo(
    () =>
      [
        { value: "auto", label: t("settings.general.modeAuto") },
        { value: "manual", label: t("settings.general.modeManual") },
      ] as const,
    [t],
  );

  const languageOptions = useMemo(
    () =>
      TARGET_LANGUAGES.map((code) => ({
        value: code,
        label:
          TARGET_LANGUAGE_NAMES[code].native === TARGET_LANGUAGE_NAMES[code].english
            ? TARGET_LANGUAGE_NAMES[code].native
            : `${TARGET_LANGUAGE_NAMES[code].native} (${TARGET_LANGUAGE_NAMES[code].english})`,
      })),
    [],
  );

  const streamStyleOptions = useMemo(
    () =>
      [
        { value: "paragraph", label: t("settings.general.streamStyleParagraph") },
        { value: "complete", label: t("settings.general.streamStyleComplete") },
        { value: "live", label: t("settings.general.streamStyleLive") },
      ] as const,
    [t],
  );

  const effectiveStreamStyle = resolveEffectiveStreamStyle(settings.values);

  const debounceOptions = useMemo(() => {
    const currentStr = String(settings.values.streamDebounceMs);
    const values = DEBOUNCE_PRESETS.includes(currentStr as (typeof DEBOUNCE_PRESETS)[number])
      ? [...DEBOUNCE_PRESETS]
      : [...DEBOUNCE_PRESETS, currentStr].sort((a, b) => Number(a) - Number(b));
    return values.map((ms) => ({
      value: ms,
      label: t("settings.general.debounceOption", { ms }),
    }));
  }, [settings.values.streamDebounceMs, t]);

  const displayModeOptions = useMemo(
    () =>
      [
        { value: "translated", label: t("settings.display.modeTranslated") },
        { value: "bilingual", label: t("settings.display.modeBilingual") },
        { value: "original", label: t("settings.display.modeOriginal") },
      ] as const,
    [t],
  );

  const expansionModeOptions = useMemo(
    () =>
      [
        { value: "auto", label: t("settings.display.expansionAuto") },
        { value: "latest", label: t("settings.display.expansionLatest") },
        { value: "never", label: t("settings.display.expansionNever") },
        { value: "always", label: t("settings.display.expansionAlways") },
      ] as const,
    [t],
  );

  const vividFoldHint = useMemo(() => {
    if (!vividStatus.vividInstalled) {
      return t("settings.display.respectVividFoldHintMissing");
    }
    return vividStatus.vividFoldEnabled
      ? t("settings.display.respectVividFoldHintActive")
      : t("settings.display.respectVividFoldHintInactive");
  }, [vividStatus.vividInstalled, vividStatus.vividFoldEnabled, t]);

  const providerOptions = useMemo(
    () =>
      [
        { value: "openai-compatible", label: t("settings.provider.providerOpenAi") },
        { value: "azure-translator", label: t("settings.provider.providerAzure") },
        { value: "anthropic", label: t("settings.provider.providerAnthropic") },
        { value: "gemini", label: t("settings.provider.providerGemini") },
        { value: "google-free", label: t("settings.provider.providerGoogleFree") },
      ] as const,
    [t],
  );
  const isAzure = draft.provider === "azure-translator";

  const credentialSummary = useMemo(() => {
    if (draft.provider !== "google-free" && !draftDestination) {
      return {
        text: t("settings.provider.credentialDestinationInvalid"),
        tone: "warning" as const,
      };
    }

    const keyRequired = resolveCredentialKeyRequired({
      provider: draft.provider,
      baseUrl: effectiveDraftBaseUrl,
      keyRequiredFromServer: credStatus?.keyRequired,
    });

    if (!keyRequired) {
      if (credStatus?.hasStoredKey && credStatus.maskedHint) {
        return {
          text: t("settings.provider.credentialStored", { hint: credStatus.maskedHint }),
          tone: "success" as const,
        };
      }
      return {
        text: t("settings.provider.credentialNotRequired"),
        tone: "muted" as const,
      };
    }

    if (!credStatus) {
      return {
        text: t("settings.provider.credentialLoading"),
        tone: "muted" as const,
      };
    }
    if (credStatus.effectiveSource === "stored") {
      return {
        text: t("settings.provider.credentialStored", {
          hint: credStatus.maskedHint ?? "••••",
        }),
        tone: "success" as const,
      };
    }
    if (credStatus.effectiveSource === "env") {
      return {
        text: t("settings.provider.credentialEnv", {
          envVar: credStatus.envVarName ?? draft.apiKeyEnvVar.trim(),
        }),
        tone: "success" as const,
      };
    }
    if (credStatus.envVarPresent && !credStatus.envVarApproved) {
      return {
        text: t("settings.provider.credentialEnvNeedsApproval", {
          envVar: credStatus.envVarName ?? draft.apiKeyEnvVar.trim(),
        }),
        tone: "warning" as const,
      };
    }
    return {
      text: t("settings.provider.credentialMissing"),
      tone: "warning" as const,
    };
  }, [credStatus, draft.provider, draft.apiKeyEnvVar, draftDestination, effectiveDraftBaseUrl, t]);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: {
          gap: layout.compact ? 16 : 20,
        },
        presetsWrap: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 6,
          paddingTop: 4,
        },
        presetChip: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 999,
          paddingHorizontal: layout.compact ? 9 : 11,
          paddingVertical: 5,
        },
        presetChipActive: {
          backgroundColor: theme.colors.accent,
          borderColor: theme.colors.accent,
        },
        presetChipText: {
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "500",
        },
        presetChipTextActive: {
          color: theme.colors.accentForeground,
          fontSize: 12,
          fontWeight: "600",
        },
        statusTextSuccess: {
          color: theme.colors.statusSuccess,
          fontSize: 13,
          fontWeight: "500",
        },
        statusTextWarning: {
          color: theme.colors.statusWarning,
          fontSize: 13,
          fontWeight: "500",
        },
        statusTextMuted: {
          color: theme.colors.foregroundMuted,
          fontSize: 13,
        },
        errorText: {
          color: theme.colors.statusDanger,
          fontSize: 12.5,
        },
        resultCard: {
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderRadius: 8,
          padding: layout.compact ? 10 : 12,
          gap: 4,
        },
        resultSuccessBorder: {
          borderColor: theme.colors.statusSuccess,
        },
        resultErrorBorder: {
          borderColor: theme.colors.statusDanger,
        },
        resultTitleSuccess: {
          color: theme.colors.statusSuccess,
          fontSize: 13,
          fontWeight: "600",
        },
        resultTitleError: {
          color: theme.colors.statusDanger,
          fontSize: 13,
          fontWeight: "600",
        },
        resultMeta: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
        },
        resultBody: {
          color: theme.colors.foreground,
          fontSize: 12.5,
        },
        statsBlock: {
          gap: 4,
        },
      }),
    [theme, layout.compact],
  );

  const hitRate = cacheStats ? computeCacheHitRate(cacheStats.hits, cacheStats.misses) : null;

  return (
    <View style={styles.container}>
      {/* Section 1: General & Translation Behavior */}
      <SettingsSection title={t("settings.sections.general")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.general.enabledLabel")}
            hint={t("settings.general.enabledHint")}
            value={settings.values.enabled}
            disabled={settings.saving}
            onValueChange={(enabled) => void saveImmediate({ enabled })}
          />
          <SettingsSelect<TranslationMode>
            label={t("settings.general.modeLabel")}
            hint={t("settings.general.modeHint")}
            value={settings.values.mode}
            options={modeOptions}
            disabled={settings.saving}
            onValueChange={(mode) => void saveImmediate({ mode })}
          />
          <SettingsSelect<TargetLanguage>
            label={t("settings.general.targetLanguageLabel")}
            hint={t("settings.general.targetLanguageHint")}
            value={settings.values.targetLanguage}
            options={languageOptions}
            disabled={settings.saving}
            onValueChange={(targetLanguage) => void saveImmediate({ targetLanguage })}
          />
          <SettingsSwitch
            label={t("settings.general.skipSameLanguageLabel")}
            hint={t("settings.general.skipSameLanguageHint")}
            value={settings.values.skipSameLanguage}
            disabled={settings.saving}
            onValueChange={(skipSameLanguage) => void saveImmediate({ skipSameLanguage })}
          />
          <SettingsSelect<StreamStyle>
            label={t("settings.general.streamStyleLabel")}
            hint={t("settings.general.streamStyleHint")}
            value={effectiveStreamStyle}
            options={streamStyleOptions}
            disabled={settings.saving}
            onValueChange={(streamStyle) =>
              void saveImmediate({
                streamStyle,
                streamWhileThinking: streamStyle !== "complete",
              })
            }
          />
          <SettingsSelect
            label={t("settings.general.streamDebounceLabel")}
            hint={t("settings.general.streamDebounceHint")}
            value={String(settings.values.streamDebounceMs)}
            options={debounceOptions}
            disabled={settings.saving || effectiveStreamStyle !== "live"}
            onValueChange={(value) => {
              const parsed = Number.parseInt(value, 10);
              if (Number.isInteger(parsed)) {
                void saveImmediate({ streamDebounceMs: parsed });
              }
            }}
          />
        </SettingsCard>
      </SettingsSection>

      {/* Section 2: Display & Interaction */}
      <SettingsSection title={t("settings.sections.display")}>
        <SettingsCard>
          <SettingsSelect<DisplayMode>
            label={t("settings.display.displayModeLabel")}
            hint={t("settings.display.displayModeHint")}
            value={settings.values.displayMode}
            options={displayModeOptions}
            disabled={settings.saving}
            onValueChange={(displayMode) => void saveImmediate({ displayMode })}
          />
          <SettingsSelect<ExpansionMode>
            label={t("settings.display.expansionModeLabel")}
            hint={t("settings.display.expansionModeHint")}
            value={settings.values.expansionMode}
            options={expansionModeOptions}
            disabled={settings.saving}
            onValueChange={(expansionMode) =>
              void saveImmediate({
                expansionMode,
                defaultCollapsed: expansionMode === "never",
              })
            }
          />
          <SettingsSwitch
            label={t("settings.display.expandWhileStreamingLabel")}
            hint={t("settings.display.expandWhileStreamingHint")}
            value={settings.values.expandWhileStreaming}
            disabled={settings.saving}
            onValueChange={(expandWhileStreaming) => void saveImmediate({ expandWhileStreaming })}
          />
          <SettingsSwitch
            label={t("settings.display.translateCollapsedLabel")}
            hint={t("settings.display.translateCollapsedHint")}
            value={settings.values.translateCollapsed}
            disabled={settings.saving}
            onValueChange={(translateCollapsed) => void saveImmediate({ translateCollapsed })}
          />
          <SettingsSwitch
            label={t("settings.display.respectVividFoldLabel")}
            hint={vividFoldHint}
            value={settings.values.respectVividFold}
            disabled={settings.saving}
            onValueChange={(respectVividFold) => void saveImmediate({ respectVividFold })}
          />
          <SettingsSwitch
            label={t("settings.display.showComposerToggleLabel")}
            hint={t("settings.display.showComposerToggleHint")}
            value={settings.values.showComposerToggle}
            disabled={settings.saving}
            onValueChange={(showComposerToggle) => void saveImmediate({ showComposerToggle })}
          />
        </SettingsCard>
      </SettingsSection>

      {/* Section 3: Provider Configuration, Private API Key, Connection Test */}
      <SettingsSection title={t("settings.sections.provider")}>
        <SettingsCard>
          <SettingsRow
            label={t("settings.provider.presetsLabel")}
            hint={t("settings.provider.presetsHint")}
          >
            <View style={styles.presetsWrap}>
              {PROVIDER_PRESETS.map((preset) => {
                const isSelected =
                  draft.provider === preset.provider &&
                  draft.baseUrl.trim() === preset.baseUrl &&
                  draft.model.trim() === preset.model;
                return (
                  <Pressable
                    key={preset.id}
                    accessibilityRole="button"
                    onPress={() => applyPreset(preset)}
                    style={[styles.presetChip, isSelected ? styles.presetChipActive : null]}
                  >
                    <Text
                      style={isSelected ? styles.presetChipTextActive : styles.presetChipText}
                    >
                      {preset.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </SettingsRow>

          <SettingsSelect<ProviderKind>
            label={t("settings.provider.providerLabel")}
            value={draft.provider}
            options={providerOptions}
            disabled={settings.saving}
            onValueChange={handleProviderChange}
          />

          <SettingsInput
            ref={baseUrlRef}
            label={t("settings.provider.baseUrlLabel")}
            hint={t("settings.provider.baseUrlHint")}
            placeholder={t("settings.provider.baseUrlPlaceholder")}
            initialValue={draft.baseUrl}
            disabled={settings.saving}
            error={baseUrlError}
            onChangeText={handleBaseUrlChange}
          />

          <SettingsInput
            ref={modelRef}
            label={t(isAzure ? "settings.provider.regionLabel" : "settings.provider.modelLabel")}
            hint={t(isAzure ? "settings.provider.regionHint" : "settings.provider.modelHint")}
            placeholder={t(isAzure ? "settings.provider.regionPlaceholder" : "settings.provider.modelPlaceholder")}
            initialValue={draft.model}
            disabled={settings.saving}
            onChangeText={(model) => setDraft((current) => ({ ...current, model }))}
          />

          <SettingsInput
            ref={apiKeyEnvVarRef}
            label={t("settings.provider.apiKeyEnvVarLabel")}
            hint={t("settings.provider.apiKeyEnvVarHint")}
            placeholder={t("settings.provider.apiKeyEnvVarPlaceholder")}
            initialValue={draft.apiKeyEnvVar}
            disabled={settings.saving}
            onChangeText={(apiKeyEnvVar) =>
              setDraft((current) => ({ ...current, apiKeyEnvVar }))
            }
          />

          <SettingsInput
            ref={timeoutRef}
            label={t("settings.provider.timeoutMsLabel")}
            hint={t("settings.provider.timeoutMsHint")}
            initialValue={draft.timeoutMsText}
            disabled={settings.saving}
            error={timeoutError}
            onChangeText={(timeoutMsText) => {
              setTimeoutError(null);
              setDraft((current) => ({ ...current, timeoutMsText }));
            }}
          />

          <SettingsInput
            ref={customPromptRef}
            label={t("settings.provider.customPromptLabel")}
            hint={t("settings.provider.customPromptHint")}
            placeholder={t("settings.provider.customPromptPlaceholder")}
            initialValue={draft.customPrompt}
            disabled={settings.saving}
            onChangeText={(customPrompt) =>
              setDraft((current) => ({ ...current, customPrompt }))
            }
          />

          <SettingsAction
            label={t("settings.provider.saveLabel")}
            hint={t("settings.provider.saveHint")}
            actionLabel={t("settings.provider.saveAction")}
            disabled={settings.saving || (!isDraftDirty && !needsEnvApprovalSave)}
            onPress={() => void handleSaveProviderConfig()}
          />

          {isDraftDirty ? (
            <SettingsAction
              label={t("settings.provider.discardLabel")}
              actionLabel={t("settings.provider.discardAction")}
              disabled={settings.saving}
              onPress={handleDiscardProviderConfig}
            />
          ) : null}
        </SettingsCard>

        {settings.saveError ? (
          <Text accessibilityRole="alert" style={styles.errorText}>
            {settings.saveError}
          </Text>
        ) : null}

        {/* Dedicated Secure Credential Management Card */}
        <SettingsCard>
          <SettingsRow label={t("settings.provider.credentialStatusLabel")}>
            <Text
              style={
                credentialSummary.tone === "success"
                  ? styles.statusTextSuccess
                  : credentialSummary.tone === "warning"
                    ? styles.statusTextWarning
                    : styles.statusTextMuted
              }
            >
              {credentialSummary.text}
            </Text>
          </SettingsRow>

          <SettingsInput
            ref={apiKeyInputRef}
            label={t("settings.provider.credentialInputLabel")}
            hint={t("settings.provider.credentialInputHint")}
            placeholder={t("settings.provider.credentialInputPlaceholder")}
            initialValue=""
            secureTextEntry={true}
            disabled={credBusy}
            error={apiKeyError}
            onChangeText={(value) => {
              setApiKeyError(null);
              setApiKeyDraft(value);
              apiKeyDraftDestinationRef.current = value.trim() ? draftDestinationRef.current : null;
            }}
          />

          <SettingsAction
            label={t("settings.provider.credentialSaveLabel")}
            actionLabel={t("settings.provider.credentialSaveAction")}
            disabled={credBusy || apiKeyDraft.trim().length === 0}
            onPress={() => void handleSaveApiKey()}
          />

          <SettingsAction
            label={t("settings.provider.credentialClearLabel")}
            actionLabel={t("settings.provider.credentialClearAction")}
            disabled={credBusy || !credStatus?.hasStoredKey}
            onPress={() => void handleClearApiKey()}
          />
        </SettingsCard>

        {/* Connection Check Card */}
        <SettingsCard>
          <SettingsAction
            label={t("settings.provider.testLabel")}
            hint={
              isUnsavedDestination
                ? t("settings.provider.testHintUnsavedDestination")
                : t("settings.provider.testHint")
            }
            actionLabel={
              testing ? t("settings.provider.testingAction") : t("settings.provider.testAction")
            }
            disabled={testing}
            onPress={() => void handleTestConnection()}
          />
        </SettingsCard>

        {testResult ? (
          <View
            style={[
              styles.resultCard,
              testResult.ok ? styles.resultSuccessBorder : styles.resultErrorBorder,
            ]}
          >
            {testResult.ok ? (
              <>
                <Text style={styles.resultTitleSuccess}>
                  {t("settings.provider.testSuccessTitle", {
                    latencyMs: Math.round(testResult.latencyMs),
                  })}
                </Text>
                <Text style={styles.resultMeta}>
                  {t("settings.provider.testSuccessDetail", {
                    provider: testResult.provider,
                    model: testResult.model,
                  })}
                </Text>
                <Text style={styles.resultBody}>
                  {t("settings.provider.testSampleLabel", {
                    input: testResult.sampleInput,
                    output: testResult.sampleOutput,
                  })}
                </Text>
              </>
            ) : (
              <>
                <Text style={styles.resultTitleError}>
                  {t("settings.provider.testFailedTitle", { code: testResult.code })}
                </Text>
                <Text style={styles.resultBody}>{testResult.message}</Text>
              </>
            )}
          </View>
        ) : null}
      </SettingsSection>

      {/* Section 4: Cache Management */}
      <SettingsSection title={t("settings.sections.cache")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.cache.enabledLabel")}
            hint={t("settings.cache.enabledHint")}
            value={settings.values.cacheEnabled}
            disabled={settings.saving}
            onValueChange={(cacheEnabled) => void saveImmediate({ cacheEnabled })}
          />
          <SettingsRow label={t("settings.cache.statsLabel")}>
            {cacheStats ? (
              <View style={styles.statsBlock}>
                <Text style={styles.resultBody}>
                  {t("settings.cache.statsSummary", {
                    memory: cacheStats.memoryEntries,
                    disk: cacheStats.diskEntries,
                    size: formatBytes(cacheStats.diskBytes),
                  })}
                </Text>
                <Text style={styles.resultMeta}>
                  {hitRate !== null
                    ? t("settings.cache.statsHitRate", {
                        rate: `${hitRate}%`,
                        hits: cacheStats.hits,
                        misses: cacheStats.misses,
                      })
                    : t("settings.cache.statsNoRequests")}
                </Text>
              </View>
            ) : (
              <Text style={styles.statusTextMuted}>{t("settings.cache.statsLoading")}</Text>
            )}
          </SettingsRow>
          <SettingsAction
            label={t("settings.cache.refreshLabel")}
            actionLabel={t("settings.cache.refreshAction")}
            disabled={cacheBusy}
            onPress={() => void loadCacheStats()}
          />
          <SettingsAction
            label={t("settings.cache.clearLabel")}
            actionLabel={t("settings.cache.clearAction")}
            disabled={cacheBusy}
            onPress={() => void handleClearCache()}
          />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}

export function TranslationSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(translationSettings);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        statusText: {
          color: theme.colors.foregroundMuted,
          fontSize: 14,
        },
        errorText: {
          color: theme.colors.statusDanger,
          fontSize: 13,
        },
      }),
    [theme],
  );

  if (settings.status === "loading") {
    return (
      <SettingsSection title={t("settings.title")}>
        <SettingsCard>
          <SettingsRow label={t("settings.loading")} />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status !== "ready") {
    return (
      <SettingsSection title={t("settings.title")}>
        <SettingsCard>
          <SettingsRow label={t("settings.loadError")}>
            <Text style={styles.errorText}>{settings.error}</Text>
          </SettingsRow>
          <SettingsAction
            label={t("settings.reloadLabel")}
            actionLabel={t("settings.reloadAction")}
            disabled={settings.saving}
            onPress={() => void settings.reload()}
          />
          {settings.status === "invalid" ? (
            <SettingsAction
              label={t("settings.resetLabel")}
              actionLabel={t("settings.resetAction")}
              disabled={settings.saving}
              onPress={() => void settings.reset()}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    );
  }

  return <ReadySettingsContent settings={settings} theme={theme} layout={layout} />;
}
