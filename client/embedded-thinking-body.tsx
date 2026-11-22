import { useTranslation } from "@getpaseo/plugin/client";
import { copyText, Icon, Markdown, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { TranslationErrorCode } from "../shared/contracts.ts";
import { DISPLAY_MODES, type DisplayMode } from "../shared/settings.ts";
import { normalizeReasoningMarkdown } from "../shared/text.ts";
import { messages } from "./messages.ts";
import type { ReasoningBodySlotProps } from "./reasoning-slot.ts";
import { openPluginSettings, useTranslationSettingsStore } from "./settings-store.ts";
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
 * Frameless reasoning translation body mounted inside vivid-activity's expanded reasoning slot.
 * Because vivid-activity only mounts this slot when a reasoning row is expanded, collapsed rows
 * incur zero upstream API calls while expanded rows immediately translate on demand.
 */
export function EmbeddedThinkingBody({
  text,
  phase,
  theme,
  layout,
  renderDefault,
}: ReasoningBodySlotProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const { values: settings } = useTranslationSettingsStore();
  const [localDisplayMode, setLocalDisplayMode] = useState<NullableDisplayMode>(null);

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
    !translation.hasTranslation &&
    text.trim().length > 0;

  const needsSettingsLink =
    translation.error?.code === "not_configured" || translation.error?.code === "auth_failed";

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
          gap: layout.compact ? 6 : 8,
          minWidth: 0,
        },
        toolbar: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: layout.compact ? 6 : 8,
        },
        toolbarLeft: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flexShrink: 1,
          minWidth: 0,
        },
        toolbarRight: {
          flexDirection: "row",
          alignItems: "center",
          gap: layout.compact ? 4 : 6,
        },
        statusRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
        },
        statusText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          fontWeight: "500",
        },
        badge: {
          backgroundColor: theme.colors.surface2,
          borderRadius: 999,
          paddingHorizontal: 6,
          paddingVertical: 2,
        },
        badgeText: {
          color: theme.colors.foregroundMuted,
          fontSize: 10,
          fontWeight: "500",
        },
        primaryChip: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          backgroundColor: theme.colors.accent,
          borderRadius: 6,
          paddingHorizontal: 8,
          paddingVertical: 3.5,
        },
        primaryChipText: {
          color: theme.colors.accentForeground,
          fontSize: 11,
          fontWeight: "600",
        },
        segmentGroup: {
          flexDirection: "row",
          alignItems: "center",
          backgroundColor: theme.colors.surface2,
          borderRadius: 7,
          padding: 2,
          gap: 2,
        },
        segmentButton: {
          paddingHorizontal: layout.compact ? 6 : 7,
          paddingVertical: 2.5,
          borderRadius: 5,
        },
        segmentButtonActive: {
          backgroundColor: theme.colors.accent,
        },
        segmentText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "500",
        },
        segmentTextActive: {
          color: theme.colors.accentForeground,
          fontSize: 11,
          fontWeight: "600",
        },
        iconButton: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: theme.colors.surface2,
          borderRadius: 6,
          paddingHorizontal: 6,
          paddingVertical: 4,
        },
        markdownWrap: {
          minWidth: 0,
        },
        dimmedOriginal: {
          minWidth: 0,
          opacity: 0.78,
        },
        dividerSection: {
          gap: 6,
          paddingTop: 8,
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
        },
        sectionLabel: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "600",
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
          fontSize: 12,
          fontWeight: "600",
          flex: 1,
        },
        errorMessage: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          lineHeight: 16,
        },
        errorActions: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
          marginTop: 2,
        },
        errorActionBtn: {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 6,
          paddingHorizontal: 9,
          paddingVertical: 4,
        },
        errorActionText: {
          color: theme.colors.foreground,
          fontSize: 11.5,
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
              <Icon name="Sparkles" size={12} color={theme.colors.accent} />
              <Text style={styles.statusText} numberOfLines={1}>
                {phase === "streaming" ? t("card.titleStreaming") : t("card.titleTranslating")}
              </Text>
            </View>
          ) : translation.skipped ? (
            <View style={styles.badge}>
              <Text style={styles.badgeText}>{t("card.badgeSameLanguage")}</Text>
            </View>
          ) : showManualTranslateButton ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("card.translateAction")}
              onPress={translation.translateNow}
              style={styles.primaryChip}
            >
              <Icon name="Languages" size={12} color={theme.colors.accentForeground} />
              <Text style={styles.primaryChipText}>{t("card.translateAction")}</Text>
            </Pressable>
          ) : null}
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
                  onPress={() => setLocalDisplayMode(mode)}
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
            style={styles.iconButton}
          >
            <Icon name="Copy" size={12} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      </View>

      {translation.status === "error" && translation.error ? (
        <View style={styles.errorBanner} accessibilityRole="alert">
          <View style={styles.errorHeaderRow}>
            <Icon name="AlertCircle" size={14} color={theme.colors.statusDanger} />
            <Text style={styles.errorTitle}>
              {resolveErrorSummary(translation.error.code, t)}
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
              <Text style={styles.errorActionText}>{t("card.retryAction")}</Text>
            </Pressable>
            {needsSettingsLink ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => openPluginSettings("translation")}
                style={styles.errorActionBtn}
              >
                <Text style={styles.errorActionText}>{t("card.openSettingsAction")}</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      {effectiveDisplayMode === "original" ? (
        <View style={styles.markdownWrap}>{renderDefault()}</View>
      ) : effectiveDisplayMode === "translated" ? (
        translation.hasTranslation ? (
          <View style={styles.markdownWrap}>
            <Markdown>{normalizedTranslated}</Markdown>
          </View>
        ) : (
          <View style={styles.dimmedOriginal}>{renderDefault()}</View>
        )
      ) : translation.skipped ? (
        <View style={styles.markdownWrap}>{renderDefault()}</View>
      ) : translation.hasTranslation ? (
        <>
          <View style={styles.markdownWrap}>
            <Markdown>{normalizedTranslated}</Markdown>
          </View>
          <View style={styles.dividerSection}>
            <Text style={styles.sectionLabel}>{t("card.originalSectionLabel")}</Text>
            <View style={styles.dimmedOriginal}>{renderDefault()}</View>
          </View>
        </>
      ) : (
        <View style={styles.dimmedOriginal}>{renderDefault()}</View>
      )}
    </View>
  );
}
