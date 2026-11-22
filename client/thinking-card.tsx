import { useTranslation, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { copyText, Icon, StreamedText, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { ThinkingTranslateItemData, TranslationErrorCode } from "../shared/contracts.ts";
import { DISPLAY_MODES, type DisplayMode } from "../shared/settings.ts";
import { extractPreviewLine } from "../shared/text.ts";
import { messages } from "./messages.ts";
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

export function ThinkingCard({
  item,
  theme,
  layout,
}: PluginTimelineItemProps<ThinkingTranslateItemData>) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const { values: settings } = useTranslationSettingsStore();
  const { text, phase } = item.data;

  const [localDisplayMode, setLocalDisplayMode] = useState<NullableDisplayMode>(null);
  const userToggledCollapseRef = useRef(false);
  const prevDefaultCollapsedRef = useRef(settings.defaultCollapsed);
  const [collapsed, setCollapsed] = useState(() => {
    if (phase === "streaming" && settings.expandWhileStreaming) {
      return false;
    }
    return settings.defaultCollapsed;
  });

  // Expand while streaming if enabled, and react to explicit defaultCollapsed setting changes
  // without abruptly collapsing a card the user was watching stream.
  useEffect(() => {
    const defaultChanged = prevDefaultCollapsedRef.current !== settings.defaultCollapsed;
    prevDefaultCollapsedRef.current = settings.defaultCollapsed;
    if (userToggledCollapseRef.current) return;
    if (phase === "streaming" && settings.expandWhileStreaming) {
      setCollapsed(false);
    } else if (defaultChanged && phase === "complete") {
      setCollapsed(settings.defaultCollapsed);
    }
  }, [phase, settings.defaultCollapsed, settings.expandWhileStreaming]);

  const effectiveDisplayMode: DisplayMode = localDisplayMode ?? settings.displayMode;

  const translation = useThinkingTranslation({
    text,
    phase,
    settings,
  });

  const isTranslating =
    translation.status === "translating" ||
    translation.status === "streaming" ||
    translation.status === "checking_cache";

  const isStreamingVisual = phase === "streaming" || translation.status === "streaming";

  const statusTitle = useMemo(() => {
    if (translation.status === "error") {
      return t("card.titleError");
    }
    if (isTranslating) {
      return phase === "streaming" ? t("card.titleStreaming") : t("card.titleTranslating");
    }
    if (translation.status === "done") {
      return t("card.titleTranslated");
    }
    if (translation.status === "skipped") {
      return t("card.titleOriginal");
    }
    if (settings.mode === "manual" && !translation.hasTranslation) {
      return t("card.titleManualPending");
    }
    return t("card.titleIdle");
  }, [translation.status, translation.hasTranslation, isTranslating, phase, settings.mode, t]);

  const headerIconName = useMemo(() => {
    if (translation.status === "error") return "AlertCircle";
    if (isTranslating) return "Sparkles";
    return "Languages";
  }, [translation.status, isTranslating]);

  const headerIconColor = useMemo(() => {
    if (translation.status === "error") return theme.colors.statusDanger;
    if (isTranslating || translation.status === "done") return theme.colors.accent;
    return theme.colors.foregroundMuted;
  }, [translation.status, isTranslating, theme.colors]);

  const subtleBadge = useMemo(() => {
    if (translation.skipped) return t("card.badgeSameLanguage");
    if (translation.fromCache && translation.status === "done") return t("card.badgeCached");
    if (phase === "streaming" && !isTranslating) return t("card.badgeStreaming");
    return null;
  }, [translation.skipped, translation.fromCache, translation.status, phase, isTranslating, t]);

  const handleToggleCollapse = useCallback(() => {
    userToggledCollapseRef.current = true;
    setCollapsed((prev) => !prev);
  }, []);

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
  }, [effectiveDisplayMode, translation.hasTranslation, translation.skipped, translation.translatedText, text, toast, t]);

  const previewText = useMemo(() => {
    const source =
      effectiveDisplayMode !== "original" && translation.hasTranslation
        ? translation.translatedText
        : text;
    return extractPreviewLine(source, layout.compact ? 68 : 112);
  }, [effectiveDisplayMode, translation.hasTranslation, translation.translatedText, text, layout.compact]);

  const showManualTranslateButton =
    settings.mode === "manual" &&
    translation.status === "idle" &&
    !translation.hasTranslation &&
    text.trim().length > 0;

  const needsSettingsLink =
    translation.error?.code === "not_configured" || translation.error?.code === "auth_failed";

  const styles = useMemo(
    () =>
      StyleSheet.create({
        card: {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 10,
          overflow: "hidden",
        },
        header: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: layout.compact ? 6 : 8,
          paddingHorizontal: layout.compact ? 10 : 12,
          paddingVertical: layout.compact ? 7 : 8,
          borderBottomWidth: collapsed ? 0 : 1,
          borderBottomColor: theme.colors.border,
        },
        headerLeft: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flexShrink: 1,
          minWidth: 0,
        },
        title: {
          color: theme.colors.foreground,
          fontSize: layout.compact ? 12 : 13,
          fontWeight: "600",
          flexShrink: 1,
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
        headerRight: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: layout.compact ? 4 : 6,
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
          paddingVertical: 3,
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
        primaryChip: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          backgroundColor: theme.colors.accent,
          borderRadius: 6,
          paddingHorizontal: 8,
          paddingVertical: 4,
        },
        primaryChipText: {
          color: theme.colors.accentForeground,
          fontSize: 11,
          fontWeight: "600",
        },
        iconButton: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 4,
          backgroundColor: theme.colors.surface2,
          borderRadius: 6,
          paddingHorizontal: layout.compact ? 6 : 7,
          paddingVertical: 4,
        },
        iconButtonText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "500",
        },
        previewRow: {
          paddingHorizontal: layout.compact ? 10 : 12,
          paddingBottom: layout.compact ? 8 : 9,
        },
        previewText: {
          color: theme.colors.foregroundMuted,
          fontSize: layout.compact ? 12 : 13,
          lineHeight: layout.compact ? 17 : 18,
        },
        body: {
          paddingHorizontal: layout.compact ? 10 : 12,
          paddingVertical: layout.compact ? 9 : 10,
          gap: layout.compact ? 8 : 10,
        },
        bodyText: {
          color: theme.colors.foreground,
          fontSize: layout.compact ? 13 : 13.5,
          lineHeight: layout.compact ? 19 : 20,
        },
        mutedBodyText: {
          color: theme.colors.foregroundMuted,
          fontSize: layout.compact ? 12.5 : 13,
          lineHeight: layout.compact ? 18 : 19,
        },
        hintRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        hintText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          fontWeight: "500",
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
          paddingVertical: 8,
          gap: 6,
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
    [theme, layout.compact, collapsed],
  );

  const viewLabels: Readonly<Record<DisplayMode, string>> = useMemo(
    () => ({
      translated: t("card.viewTranslated"),
      bilingual: t("card.viewBilingual"),
      original: t("card.viewOriginal"),
    }),
    [t],
  );

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={collapsed ? t("card.expandA11y") : t("card.collapseA11y")}
          onPress={handleToggleCollapse}
          style={styles.headerLeft}
        >
          <Icon name={headerIconName} size={14} color={headerIconColor} />
          <Text style={styles.title} numberOfLines={1}>
            {statusTitle}
          </Text>
          {subtleBadge ? (
            <View style={styles.badge}>
              <Text style={styles.badgeText}>{subtleBadge}</Text>
            </View>
          ) : null}
        </Pressable>

        <View style={styles.headerRight}>
          {showManualTranslateButton ? (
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

          {!collapsed ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("card.copyAction")}
              onPress={handleCopy}
              style={styles.iconButton}
            >
              <Icon name="Copy" size={12} color={theme.colors.foregroundMuted} />
              {!layout.compact ? (
                <Text style={styles.iconButtonText}>{t("card.copyAction")}</Text>
              ) : null}
            </Pressable>
          ) : null}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={collapsed ? t("card.expandA11y") : t("card.collapseA11y")}
            onPress={handleToggleCollapse}
            style={styles.iconButton}
          >
            <Icon
              name={collapsed ? "ChevronDown" : "ChevronUp"}
              size={14}
              color={theme.colors.foregroundMuted}
            />
          </Pressable>
        </View>
      </View>

      {collapsed ? (
        previewText ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("card.expandA11y")}
            onPress={handleToggleCollapse}
            style={styles.previewRow}
          >
            <Text style={styles.previewText} numberOfLines={1}>
              {previewText}
            </Text>
          </Pressable>
        ) : null
      ) : (
        <View style={styles.body}>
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
            <StreamedText text={text} phase={phase} style={styles.bodyText} />
          ) : effectiveDisplayMode === "translated" ? (
            translation.hasTranslation ? (
              <StreamedText
                text={translation.translatedText}
                phase={isStreamingVisual ? "streaming" : "complete"}
                style={styles.bodyText}
              />
            ) : (
              <>
                {isTranslating ? (
                  <View style={styles.hintRow}>
                    <Icon name="Sparkles" size={12} color={theme.colors.accent} />
                    <Text style={styles.hintText}>{t("card.translatingHint")}</Text>
                  </View>
                ) : null}
                <StreamedText text={text} phase={phase} style={styles.mutedBodyText} />
              </>
            )
          ) : translation.skipped ? (
            <StreamedText text={text} phase={phase} style={styles.bodyText} />
          ) : translation.hasTranslation ? (
            <>
              <StreamedText
                text={translation.translatedText}
                phase={isStreamingVisual ? "streaming" : "complete"}
                style={styles.bodyText}
              />
              <View style={styles.dividerSection}>
                <Text style={styles.sectionLabel}>{t("card.originalSectionLabel")}</Text>
                <StreamedText text={text} phase={phase} style={styles.mutedBodyText} />
              </View>
            </>
          ) : (
            <>
              {isTranslating ? (
                <View style={styles.hintRow}>
                  <Icon name="Sparkles" size={12} color={theme.colors.accent} />
                  <Text style={styles.hintText}>{t("card.translatingHint")}</Text>
                </View>
              ) : null}
              <StreamedText text={text} phase={phase} style={styles.mutedBodyText} />
            </>
          )}
        </View>
      )}
    </View>
  );
}
