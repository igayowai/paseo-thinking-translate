import { useTranslation } from "@getpaseo/plugin/client";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { TranslationErrorCode } from "../shared/contracts.ts";
import { DISPLAY_MODES, type DisplayMode } from "../shared/settings.ts";
import { normalizeReasoningMarkdown, reasoningFoldKey } from "../shared/text.ts";
import { messages } from "./messages.ts";
import type { ReasoningBodySlotProps } from "./reasoning-slot.ts";
import { useClientRuntime, useRuntimeSettingsValues } from "./runtime-context.tsx";
import { useThinkingTranslation } from "./use-thinking-translation.ts";

type NullableDisplayMode = DisplayMode | null;
type EnMessages = typeof messages.resources.en;
type TranslateHook = typeof useTranslation<EnMessages>;

function resolveErrorSummary(
  code: TranslationErrorCode,
  t: ReturnType<TranslateHook>["t"],
): string {
  switch (code) {
    case "not_configured":
      return t("card.errorCodeNotConfigured");
    case "auth_failed":
      return t("card.errorCodeAuthFailed");
    case "rate_limited":
      return t("card.errorCodeRateLimited");
    case "timeout":
      return t("card.errorCodeTimeout");
    case "network_error":
      return t("card.errorCodeNetwork");
    default:
      return t("card.errorCodeGeneric");
  }
}

/**
 * Embedded reasoning translation body mounted inside vivid-activity's expanded details slot.
 * Renders translated text back through Vivid's native renderDefault({ text, phase: "complete" })
 * engine so numbered steps, checkmarks, vertical connectors, 12px typography, and scroll limits
 * stay 100% consistent with Vivid Activity.
 */
export function EmbeddedThinkingBody({
  agentId,
  text,
  phase,
  theme,
  layout,
  renderDefault,
}: ReasoningBodySlotProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const runtime = useClientRuntime();
  const { values: settings } = useRuntimeSettingsValues();
  const isStreaming = phase === "streaming";

  const overrideCache = runtime.settingsStore.cardOverrideCache;
  const completedOverrideKey = useMemo(
    () => (isStreaming ? "" : `${agentId}\u0000${reasoningFoldKey(text)}`),
    [agentId, isStreaming, text],
  );

  const [localDisplayMode, setLocalDisplayMode] = useState<NullableDisplayMode>(() =>
    completedOverrideKey ? (overrideCache.get(completedOverrideKey)?.displayMode ?? null) : null,
  );
  const prevOverrideKeyRef = useRef(completedOverrideKey);
  const prevIsStreamingRef = useRef(isStreaming);

  useEffect(() => {
    const wasStreaming = prevIsStreamingRef.current;
    const prevKey = prevOverrideKeyRef.current;
    prevIsStreamingRef.current = isStreaming;
    prevOverrideKeyRef.current = completedOverrideKey;

    if (!completedOverrideKey || completedOverrideKey === prevKey) {
      return;
    }

    if (wasStreaming && !isStreaming) {
      if (localDisplayMode !== null) {
        overrideCache.set(completedOverrideKey, { displayMode: localDisplayMode });
      }
      return;
    }

    const cached = overrideCache.get(completedOverrideKey);
    setLocalDisplayMode(cached?.displayMode ?? null);
  }, [completedOverrideKey, isStreaming, overrideCache, localDisplayMode]);

  const handleSelectDisplayMode = useCallback(
    (mode: DisplayMode) => {
      setLocalDisplayMode(mode);
      if (completedOverrideKey) {
        overrideCache.set(completedOverrideKey, { displayMode: mode });
      }
    },
    [completedOverrideKey, overrideCache],
  );

  const effectiveDisplayMode: DisplayMode = localDisplayMode ?? settings.displayMode;

  const translation = useThinkingTranslation({
    text,
    phase,
    settings,
    isExpanded: true,
  });

  const isTranslating =
    translation.status === "translating" ||
    translation.status === "streaming" ||
    translation.status === "checking_cache";

  const showManualTranslateButton =
    settings.mode === "manual" &&
    translation.status === "idle" &&
    translation.untranslatedCount > 0 &&
    text.trim().length > 0;

  const manualTranslateLabel = translation.hasTranslation
    ? t("card.translateRemainingAction")
    : t("card.translateAction");

  const needsSettingsLink =
    translation.error?.code === "not_configured" || translation.error?.code === "auth_failed";

  const isPartialFailure = translation.failedCount > 0 && translation.hasTranslation;
  const showErrorBanner = Boolean(
    translation.error && (translation.status === "error" || translation.failedCount > 0),
  );

  const normalizedTranslated = useMemo(
    () =>
      translation.hasTranslation
        ? normalizeReasoningMarkdown(translation.translatedText)
        : "",
    [translation.hasTranslation, translation.translatedText],
  );

  const handleCopy = useCallback(() => {
    let payload = text;
    if (effectiveDisplayMode === "translated" && translation.hasTranslation) {
      payload = translation.translatedText;
    } else if (
      effectiveDisplayMode === "bilingual" &&
      translation.hasTranslation &&
      !translation.skipped
    ) {
      payload = `${translation.translatedText}\n\n---\n\n${text}`;
    }
    void copyText(payload)
      .then(() => {
        toast.show(t("card.copiedToast"), { variant: "success" });
      })
      .catch(() => {
        toast.error(t("card.copyFailedToast"));
      });
  }, [
    effectiveDisplayMode,
    translation.hasTranslation,
    translation.skipped,
    translation.translatedText,
    text,
    toast,
    t,
  ]);

  const viewLabels: Readonly<Record<DisplayMode, string>> = useMemo(
    () => ({
      translated: t("card.viewTranslated"),
      bilingual: t("card.viewBilingual"),
      original: t("card.viewOriginal"),
    }),
    [t],
  );

  const styles = useMemo(
    () =>
      StyleSheet.create({
        root: {
          minWidth: 0,
        },
        toolbar: {
          minHeight: 28,
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: layout.compact ? 6 : 8,
          paddingHorizontal: 8,
          paddingVertical: 4,
          backgroundColor: theme.colors.surface1,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        },
        toolbarLeft: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          flexShrink: 1,
          minWidth: 0,
        },
        toolbarRight: {
          flexDirection: "row",
          alignItems: "center",
          gap: layout.compact ? 6 : 8,
        },
        statusRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minWidth: 0,
        },
        iconRail: {
          width: 14,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        },
        statusText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "500",
        },
        manualChip: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 5,
          paddingHorizontal: 7,
          paddingVertical: 2,
        },
        manualChipText: {
          color: theme.colors.foreground,
          fontSize: 11,
          fontWeight: "500",
        },
        segmentGroup: {
          flexDirection: "row",
          alignItems: "center",
          backgroundColor: theme.colors.surface2,
          borderRadius: 6,
          padding: 2,
          gap: 2,
        },
        segmentButton: {
          paddingHorizontal: layout.compact ? 6 : 7,
          paddingVertical: 2,
          borderRadius: 4,
          borderWidth: 1,
          borderColor: theme.colors.surface2,
        },
        segmentButtonActive: {
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
        },
        segmentText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "500",
        },
        segmentTextActive: {
          color: theme.colors.foreground,
          fontSize: 11,
          fontWeight: "600",
        },
        ghostButton: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 4,
          paddingLeft: 4,
          paddingRight: 0,
          paddingVertical: 2,
        },
        ghostButtonText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "500",
        },
        bodyWrap: {
          minWidth: 0,
        },
        loadingFallback: {
          minWidth: 0,
          opacity: 0.65,
        },
        bilingualDivider: {
          minWidth: 0,
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
        },
        originalLabel: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "500",
          paddingHorizontal: 8,
          paddingTop: 6,
        },
        bilingualOriginal: {
          minWidth: 0,
          opacity: 0.72,
        },
        errorWrap: {
          paddingHorizontal: 8,
          paddingTop: 8,
        },
        errorBanner: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.statusDanger,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: layout.compact ? 9 : 10,
          paddingVertical: 7,
          gap: 5,
        },
        errorHeaderRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        errorTitle: {
          color: theme.colors.statusDanger,
          fontSize: 11.5,
          fontWeight: "600",
          flex: 1,
        },
        errorMessage: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          lineHeight: 15,
        },
        errorActions: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
          marginTop: 2,
        },
        errorActionBtn: {
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 5,
          paddingHorizontal: 8,
          paddingVertical: 3,
        },
        errorActionText: {
          color: theme.colors.foreground,
          fontSize: 11,
          fontWeight: "600",
        },
      }),
    [theme, layout.compact],
  );

  return (
    <View style={styles.root}>
      <View style={styles.toolbar}>
        <View style={styles.toolbarLeft}>
          {isTranslating ? (
            <View style={styles.statusRow}>
              <View style={styles.iconRail}>
                <Icon name="Sparkles" size={11} color={theme.colors.foregroundMuted} />
              </View>
              <Text style={styles.statusText} numberOfLines={1}>
                {phase === "streaming"
                  ? t("card.titleStreaming")
                  : translation.progress && translation.progress.total > 1
                    ? t("card.titleTranslatingProgress", {
                        completed: translation.progress.completed,
                        total: translation.progress.total,
                      })
                    : t("card.titleTranslating")}
              </Text>
            </View>
          ) : showManualTranslateButton ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={manualTranslateLabel}
              onPress={translation.translateNow}
              style={styles.manualChip}
            >
              <Icon name="Languages" size={11} color={theme.colors.foreground} />
              <Text style={styles.manualChipText}>{manualTranslateLabel}</Text>
            </Pressable>
          ) : (
            <View style={styles.statusRow}>
              <View style={styles.iconRail}>
                <Icon name="Languages" size={11} color={theme.colors.foregroundMuted} />
              </View>
              <Text style={styles.statusText} numberOfLines={1}>
                {viewLabels[effectiveDisplayMode]}
              </Text>
            </View>
          )}
        </View>

        <View style={styles.toolbarRight}>
          <View style={styles.segmentGroup}>
            {DISPLAY_MODES.map((mode) => {
              const active = effectiveDisplayMode === mode;
              return (
                <Pressable
                  key={mode}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => handleSelectDisplayMode(mode)}
                  style={[styles.segmentButton, active ? styles.segmentButtonActive : null]}
                >
                  <Text style={active ? styles.segmentTextActive : styles.segmentText}>
                    {viewLabels[mode]}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("card.copyAction")}
            onPress={handleCopy}
            style={styles.ghostButton}
          >
            <Icon name="Copy" size={11} color={theme.colors.foregroundMuted} />
            {!layout.compact ? (
              <Text style={styles.ghostButtonText}>{t("card.copyAction")}</Text>
            ) : null}
          </Pressable>
        </View>
      </View>

      {showErrorBanner && translation.error ? (
        <View style={styles.errorWrap}>
          <View style={styles.errorBanner} accessibilityRole="alert">
            <View style={styles.errorHeaderRow}>
              <Icon name="AlertCircle" size={13} color={theme.colors.statusDanger} />
              <Text style={styles.errorTitle}>
                {isPartialFailure
                  ? t("card.partialErrorTitle", { count: translation.failedCount })
                  : resolveErrorSummary(translation.error.code, t)}
              </Text>
            </View>
            {translation.error.message ? (
              <Text style={styles.errorMessage}>{translation.error.message}</Text>
            ) : null}
            <View style={styles.errorActions}>
              <Pressable
                accessibilityRole="button"
                onPress={translation.retry}
                style={styles.errorActionBtn}
              >
                <Text style={styles.errorActionText}>
                  {isPartialFailure ? t("card.retryFailedAction") : t("card.retryAction")}
                </Text>
              </Pressable>
              {needsSettingsLink ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => runtime.settingsStore.openPluginSettings("translation")}
                  style={styles.errorActionBtn}
                >
                  <Text style={styles.errorActionText}>{t("card.openSettingsAction")}</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        </View>
      ) : null}

      {effectiveDisplayMode === "original" ? (
        <View style={styles.bodyWrap}>{renderDefault()}</View>
      ) : effectiveDisplayMode === "translated" ? (
        translation.hasTranslation ? (
          <View style={styles.bodyWrap}>
            {renderDefault({ text: normalizedTranslated, phase: "complete" })}
          </View>
        ) : (
          <View style={styles.loadingFallback}>{renderDefault()}</View>
        )
      ) : translation.skipped ? (
        <View style={styles.bodyWrap}>{renderDefault()}</View>
      ) : translation.hasTranslation ? (
        <>
          <View style={styles.bodyWrap}>
            {renderDefault({ text: normalizedTranslated, phase: "complete" })}
          </View>
          <View style={styles.bilingualDivider}>
            <Text style={styles.originalLabel}>{t("card.originalSectionLabel")}</Text>
            <View style={styles.bilingualOriginal}>{renderDefault()}</View>
          </View>
        </>
      ) : (
        <View style={styles.loadingFallback}>{renderDefault()}</View>
      )}
    </View>
  );
}
