import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import {
  useAgent,
  useTranslation,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { copyText, Icon, Markdown, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { ThinkingTranslateItemData, TranslationErrorCode } from "../shared/contracts.ts";
import { DISPLAY_MODES, type DisplayMode } from "../shared/settings.ts";
import {
  extractPreviewLine,
  normalizeReasoningMarkdown,
  reasoningFoldKey,
} from "../shared/text.ts";
import { messages } from "./messages.ts";
import {
  useClientRuntime,
  useRuntimeIsLatestReasoning,
  useRuntimeObserveAgentVividFold,
  useRuntimeSettingsValues,
  useRuntimeVividCompatStatus,
} from "./runtime-context.tsx";
import { useThinkingTranslation } from "./use-thinking-translation.ts";
import {
  resolveEffectiveExpansionMode,
  shouldExpandReasoningCard,
} from "./vivid-compat.ts";

type NullableDisplayMode = DisplayMode | null;
type NullableBoolean = boolean | null;
type EnMessages = typeof messages.resources.en;
type TranslateHook = typeof useTranslation<EnMessages>;

function selectAgentLastActivityMs(agent: PluginAgentSnapshot): number | null {
  const parsed = Date.parse(agent.lastActivityAt);
  return Number.isFinite(parsed) ? parsed : null;
}

function selectAgentIsRunning(agent: PluginAgentSnapshot): boolean {
  return agent.status === "running";
}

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
  agentId,
  item,
  timestamp,
  theme,
  layout,
}: PluginTimelineItemProps<ThinkingTranslateItemData>) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const runtime = useClientRuntime();
  const { values: settings } = useRuntimeSettingsValues();
  const vividStatus = useRuntimeVividCompatStatus();
  const { text, phase } = item.data;
  const isStreaming = phase === "streaming";
  const agentLastActivityMs = useAgent(agentId, selectAgentLastActivityMs, Object.is);
  const agentIsRunning = useAgent(agentId, selectAgentIsRunning, Object.is) ?? false;

  useRuntimeObserveAgentVividFold(agentId, phase, settings.respectVividFold, agentIsRunning);
  const isLatest = useRuntimeIsLatestReasoning(
    agentId,
    timestamp,
    isStreaming,
    text,
    agentLastActivityMs,
  );

  const effectiveExpansionMode = useMemo(
    () => resolveEffectiveExpansionMode(settings, vividStatus),
    [settings.expansionMode, settings.defaultCollapsed, vividStatus],
  );

  const autoExpanded = shouldExpandReasoningCard({
    effectiveMode: effectiveExpansionMode,
    isStreaming,
    isLatest,
    expandWhileStreaming: settings.expandWhileStreaming,
  });

  const overrideCache = runtime.settingsStore.cardOverrideCache;
  const completedOverrideKey = useMemo(
    () => (isStreaming ? "" : `${agentId}\u0000${reasoningFoldKey(text)}`),
    [agentId, isStreaming, text],
  );

  const [localDisplayMode, setLocalDisplayMode] = useState<NullableDisplayMode>(() =>
    completedOverrideKey ? (overrideCache.get(completedOverrideKey)?.displayMode ?? null) : null,
  );
  const [userCollapsedOverride, setUserCollapsedOverride] = useState<NullableBoolean>(() =>
    completedOverrideKey ? (overrideCache.get(completedOverrideKey)?.collapsed ?? null) : null,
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
      // Carry forward any user choice made during streaming onto the stabilized completed key
      if (userCollapsedOverride !== null || localDisplayMode !== null) {
        overrideCache.set(completedOverrideKey, {
          ...(userCollapsedOverride !== null ? { collapsed: userCollapsedOverride } : {}),
          ...(localDisplayMode !== null ? { displayMode: localDisplayMode } : {}),
        });
      }
      return;
    }

    // Recycled virtualized item pointing at a different completed card: restore cached overrides
    const cached = overrideCache.get(completedOverrideKey);
    setLocalDisplayMode(cached?.displayMode ?? null);
    setUserCollapsedOverride(cached?.collapsed ?? null);
  }, [
    completedOverrideKey,
    isStreaming,
    overrideCache,
    userCollapsedOverride,
    localDisplayMode,
  ]);

  const collapsed = userCollapsedOverride ?? !autoExpanded;
  const effectiveDisplayMode: DisplayMode = localDisplayMode ?? settings.displayMode;

  const translation = useThinkingTranslation({
    text,
    phase,
    settings,
    isExpanded: !collapsed,
  });

  const isTranslating =
    translation.status === "translating" ||
    translation.status === "streaming" ||
    (!collapsed && translation.status === "checking_cache");

  const statusTitle = useMemo(() => {
    if (translation.status === "error") {
      return t("card.titleError");
    }
    if (isTranslating) {
      if (isStreaming) {
        return t("card.titleStreaming");
      }
      if (translation.progress && translation.progress.total > 1) {
        return t("card.titleTranslatingProgress", {
          completed: translation.progress.completed,
          total: translation.progress.total,
        });
      }
      return t("card.titleTranslating");
    }
    return t("card.titleIdle");
  }, [translation.status, translation.progress, isTranslating, isStreaming, t]);

  const headerIconName = useMemo(() => {
    if (translation.status === "error") return "AlertCircle";
    if (isTranslating) return "Sparkles";
    return "Languages";
  }, [translation.status, isTranslating]);

  const headerIconColor = useMemo(() => {
    if (translation.status === "error") return theme.colors.statusDanger;
    return theme.colors.foregroundMuted;
  }, [translation.status, theme.colors]);

  const subtleBadge = useMemo(() => {
    if (isStreaming && !isTranslating) return t("card.badgeStreaming");
    return null;
  }, [isStreaming, isTranslating, t]);

  const handleToggleCollapse = useCallback(() => {
    setUserCollapsedOverride((prev) => {
      const next = !(prev ?? !autoExpanded);
      if (completedOverrideKey) {
        overrideCache.set(completedOverrideKey, { collapsed: next });
      }
      return next;
    });
  }, [autoExpanded, completedOverrideKey, overrideCache]);

  const handleSelectDisplayMode = useCallback(
    (mode: DisplayMode) => {
      setLocalDisplayMode(mode);
      if (completedOverrideKey) {
        overrideCache.set(completedOverrideKey, { displayMode: mode });
      }
    },
    [completedOverrideKey, overrideCache],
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

  const previewText = useMemo(() => {
    const source =
      effectiveDisplayMode !== "original" && translation.hasTranslation
        ? translation.translatedText
        : text;
    if (!source.trim()) return "";
    return extractPreviewLine(source, layout.compact ? 60 : 108);
  }, [
    effectiveDisplayMode,
    translation.hasTranslation,
    translation.translatedText,
    text,
    layout.compact,
  ]);

  // Skip body Markdown normalization while collapsed so virtualized scrolling stays cheap
  const normalizedOriginal = useMemo(
    () => (collapsed ? "" : normalizeReasoningMarkdown(text)),
    [collapsed, text],
  );
  const normalizedTranslated = useMemo(
    () =>
      !collapsed && translation.hasTranslation
        ? normalizeReasoningMarkdown(translation.translatedText)
        : "",
    [collapsed, translation.hasTranslation, translation.translatedText],
  );

  const showManualTranslateButton =
    !collapsed &&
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
        collapsedRow: {
          flexDirection: "row",
          alignItems: "center",
          minHeight: layout.compact ? 32 : 34,
          gap: layout.compact ? 6 : 8,
          paddingHorizontal: layout.compact ? 10 : 12,
          paddingVertical: layout.compact ? 7 : 8,
        },
        collapsedTitle: {
          color: theme.colors.foreground,
          fontSize: layout.compact ? 12 : 12.5,
          lineHeight: 18,
          fontWeight: "600",
          flexShrink: 0,
        },
        collapsedPreview: {
          color: theme.colors.foregroundMuted,
          fontSize: layout.compact ? 12 : 12.5,
          lineHeight: 18,
          flex: 1,
          minWidth: 0,
        },
        header: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: layout.compact ? 6 : 8,
          paddingHorizontal: layout.compact ? 10 : 12,
          paddingVertical: layout.compact ? 7 : 8,
          borderBottomWidth: 1,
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
        primaryChip: {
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
        primaryChipText: {
          color: theme.colors.foreground,
          fontSize: 11,
          fontWeight: "500",
        },
        iconButton: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 4,
          paddingHorizontal: 4,
          paddingVertical: 2,
        },
        iconButtonText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "500",
        },
        body: {
          paddingHorizontal: layout.compact ? 12 : 14,
          paddingVertical: layout.compact ? 9 : 10,
          gap: layout.compact ? 8 : 10,
          minWidth: 0,
        },
        markdownWrap: {
          minWidth: 0,
        },
        dimmedOriginal: {
          minWidth: 0,
          opacity: 0.78,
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
    [theme, layout.compact],
  );

  const viewLabels: Readonly<Record<DisplayMode, string>> = useMemo(
    () => ({
      translated: t("card.viewTranslated"),
      bilingual: t("card.viewBilingual"),
      original: t("card.viewOriginal"),
    }),
    [t],
  );

  if (collapsed) {
    return (
      <View style={styles.card}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("card.expandA11y")}
          onPress={handleToggleCollapse}
          style={styles.collapsedRow}
        >
          <Icon name={headerIconName} size={13} color={headerIconColor} />
          <Text style={styles.collapsedTitle} numberOfLines={1} ellipsizeMode="tail">
            {statusTitle}
          </Text>
          {previewText ? (
            <Text style={styles.collapsedPreview} numberOfLines={1} ellipsizeMode="tail">
              {previewText}
            </Text>
          ) : null}
          <Icon name="ChevronDown" size={14} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>
    );
  }

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("card.collapseA11y")}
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
              accessibilityLabel={manualTranslateLabel}
              onPress={translation.translateNow}
              style={styles.primaryChip}
            >
              <Icon name="Languages" size={11} color={theme.colors.foreground} />
              <Text style={styles.primaryChipText}>{manualTranslateLabel}</Text>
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
            style={styles.iconButton}
          >
            <Icon name="Copy" size={11} color={theme.colors.foregroundMuted} />
            {!layout.compact ? (
              <Text style={styles.iconButtonText}>{t("card.copyAction")}</Text>
            ) : null}
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("card.collapseA11y")}
            onPress={handleToggleCollapse}
            style={styles.iconButton}
          >
            <Icon name="ChevronUp" size={14} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      </View>

      <View style={styles.body}>
        {showErrorBanner && translation.error ? (
          <View style={styles.errorBanner} accessibilityRole="alert">
            <View style={styles.errorHeaderRow}>
              <Icon name="AlertCircle" size={14} color={theme.colors.statusDanger} />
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
        ) : null}

        {effectiveDisplayMode === "original" ? (
          <View style={styles.markdownWrap}>
            <Markdown>{normalizedOriginal}</Markdown>
          </View>
        ) : effectiveDisplayMode === "translated" ? (
          translation.hasTranslation ? (
            <View style={styles.markdownWrap}>
              <Markdown>{normalizedTranslated}</Markdown>
            </View>
          ) : (
            <>
              {isTranslating ? (
                <View style={styles.hintRow}>
                  <Icon name="Sparkles" size={11} color={theme.colors.foregroundMuted} />
                  <Text style={styles.hintText}>{t("card.translatingHint")}</Text>
                </View>
              ) : null}
              <View style={styles.dimmedOriginal}>
                <Markdown>{normalizedOriginal}</Markdown>
              </View>
            </>
          )
        ) : translation.skipped ? (
          <View style={styles.markdownWrap}>
            <Markdown>{normalizedOriginal}</Markdown>
          </View>
        ) : translation.hasTranslation ? (
          <>
            <View style={styles.markdownWrap}>
              <Markdown>{normalizedTranslated}</Markdown>
            </View>
            <View style={styles.dividerSection}>
              <Text style={styles.sectionLabel}>{t("card.originalSectionLabel")}</Text>
              <View style={styles.dimmedOriginal}>
                <Markdown>{normalizedOriginal}</Markdown>
              </View>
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
            <View style={styles.dimmedOriginal}>
              <Markdown>{normalizedOriginal}</Markdown>
            </View>
          </>
        )}
      </View>
    </View>
  );
}
