import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { z } from "zod";
import { ComposerTranslationToggle } from "./client/composer-toggle.tsx";
import { EmbeddedThinkingBody } from "./client/embedded-thinking-body.tsx";
import { messages } from "./client/messages.ts";
import { getReasoningBodySlotRegistry } from "./client/reasoning-slot.ts";
import { TranslationSettingsScreen } from "./client/settings-screen.tsx";
import {
  bindSettingsStore,
  getSettingsStoreSnapshot,
  patchTranslationSettings,
  subscribeSettingsStore,
} from "./client/settings-store.ts";
import { ThinkingCard } from "./client/thinking-card.tsx";
import { bindVividCompat, shouldYieldToVividFold } from "./client/vivid-compat.ts";
import {
  THINKING_TRANSLATE_KIND,
  THINKING_TRANSLATE_VERSION,
  thinkingTranslateItemSchema,
} from "./shared/contracts.ts";
import { DISPLAY_MODES, type DisplayMode } from "./shared/settings.ts";

const nudgeSchema = z.object({});
const EmptyNudge = () => null;

function nextDisplayMode(current: DisplayMode): DisplayMode {
  const idx = DISPLAY_MODES.indexOf(current);
  return DISPLAY_MODES[(idx + 1) % DISPLAY_MODES.length];
}

export default function contribute(client: PluginClientContext) {
  let disposed = false;
  let nudgeRegistration: PluginCleanup | null = null;

  // Toggle a dummy renderer registration so Paseo's projection snapshot actually changes
  // even under React 19 batching (avoiding add+remove in the same synchronous tick).
  const nudge = () => {
    if (disposed) return;
    if (nudgeRegistration) {
      const remove = nudgeRegistration;
      nudgeRegistration = null;
      void remove();
    } else {
      nudgeRegistration = client.addTimelineRenderer({
        kind: "thinking-translate-nudge",
        version: 1,
        schema: nudgeSchema,
        Component: EmptyNudge,
      });
    }
  };

  const slotRegistry = getReasoningBodySlotRegistry();
  const unbindStore = bindSettingsStore(client);
  const unbindVividCompat = bindVividCompat(client, nudge);

  const removeRenderer = client.addTimelineRenderer({
    kind: THINKING_TRANSLATE_KIND,
    version: THINKING_TRANSLATE_VERSION,
    schema: thinkingTranslateItemSchema,
    Component: ThinkingCard,
  });

  // Dynamic contributions:
  // - When vivid-activity hosts the reasoning body slot and respectVividFold is on, we mount
  //   EmbeddedThinkingBody inside Vivid's slot and unregister our standalone transformer so
  //   Vivid keeps 100% ownership of headers, timers, step counts, and turn folding.
  // - When Vivid slot is unavailable or respectVividFold is off, we register our standalone
  //   transformer and render ThinkingCard (still yielding legacy folded turns when applicable).
  let removeSlotProvider: PluginCleanup | null = null;
  let removeTransformer: PluginCleanup | null = null;
  let removeComposerItem: PluginCleanup | null = null;
  let prevRespectVividFold = getSettingsStoreSnapshot().values.respectVividFold;

  const syncDynamicContributions = () => {
    const { values } = getSettingsStoreSnapshot();

    if (values.enabled && !removeSlotProvider) {
      removeSlotProvider = slotRegistry.registerProvider({
        id: "paseo-thinking-translate",
        priority: 10,
        Component: EmbeddedThinkingBody,
      });
    } else if (!values.enabled && removeSlotProvider) {
      const remover = removeSlotProvider;
      removeSlotProvider = null;
      void remover();
    }

    const vividSlotActive = values.respectVividFold && slotRegistry.hasActiveHost();
    const shouldRegisterTransformer = values.enabled && !vividSlotActive;

    if (shouldRegisterTransformer && !removeTransformer) {
      removeTransformer = client.addTimelineTransformer({
        id: "thinking-translate",
        query: { itemType: "reasoning" },
        transform: ({ item, phase }) => {
          const current = getSettingsStoreSnapshot().values;
          if (
            phase !== "streaming" &&
            current.respectVividFold &&
            shouldYieldToVividFold(item.text)
          ) {
            return undefined;
          }
          return {
            items: [
              {
                type: "plugin",
                kind: THINKING_TRANSLATE_KIND,
                version: THINKING_TRANSLATE_VERSION,
                data: {
                  text: item.text,
                  phase,
                },
              },
            ],
          };
        },
      });
    } else if (!shouldRegisterTransformer && removeTransformer) {
      const remover = removeTransformer;
      removeTransformer = null;
      void remover();
    } else if (shouldRegisterTransformer && values.respectVividFold !== prevRespectVividFold) {
      nudge();
    }

    prevRespectVividFold = values.respectVividFold;

    if (values.showComposerToggle && !removeComposerItem) {
      removeComposerItem = client.addComposerItem({
        id: "thinking-translate-toggle",
        Component: ComposerTranslationToggle,
      });
    } else if (!values.showComposerToggle && removeComposerItem) {
      const remover = removeComposerItem;
      removeComposerItem = null;
      void remover();
    }
  };

  syncDynamicContributions();
  const unsubscribeStore = subscribeSettingsStore(syncDynamicContributions);
  const unsubscribeSlot = slotRegistry.subscribe(syncDynamicContributions);

  const removeSettingsScreen = client.addSettingsScreen({
    id: "translation",
    title: messages.message("settings.title"),
    icon: "Languages",
    Component: TranslationSettingsScreen,
  });

  const removeToggleCommand = client.addCommandCenterItem({
    id: "toggle-translation",
    title: messages.message("commands.toggleTitle"),
    icon: "Languages",
    keywords: ["thinking", "translate", "toggle", "reasoning", "翻译", "思考"],
    context: "global",
    async onSelect() {
      const current = getSettingsStoreSnapshot().values.enabled;
      await patchTranslationSettings({ enabled: !current });
    },
  });

  const removeCycleCommand = client.addCommandCenterItem({
    id: "cycle-display-mode",
    title: messages.message("commands.cycleDisplayTitle"),
    icon: "Columns2",
    keywords: ["thinking", "translate", "bilingual", "original", "双语", "译文", "原文"],
    context: "global",
    async onSelect() {
      const current = getSettingsStoreSnapshot().values.displayMode;
      await patchTranslationSettings({ displayMode: nextDisplayMode(current) });
    },
  });

  const removeOpenSettingsCommand = client.addCommandCenterItem({
    id: "open-settings",
    title: messages.message("commands.openSettingsTitle"),
    icon: "Settings",
    keywords: ["thinking", "translate", "settings", "api", "翻译设置"],
    context: "global",
    onSelect({ openSettings }) {
      openSettings("translation");
    },
  });

  const removeSlashCommand = client.addSlashCommand({
    name: "think-translate",
    description: messages.message("slash.description"),
    argumentHint: messages.message("slash.argumentHint"),
    context: "workspace",
    async onSubmit({ args, openSettings }) {
      const normalized = args.trim().toLowerCase();
      if (!normalized || normalized === "toggle") {
        const current = getSettingsStoreSnapshot().values.enabled;
        await patchTranslationSettings({ enabled: !current });
        return;
      }
      if (normalized === "on") {
        await patchTranslationSettings({ enabled: true });
        return;
      }
      if (normalized === "off") {
        await patchTranslationSettings({ enabled: false });
        return;
      }
      if (normalized === "auto" || normalized === "manual") {
        await patchTranslationSettings({ enabled: true, mode: normalized });
        return;
      }
      if (
        normalized === "translated" ||
        normalized === "bilingual" ||
        normalized === "original"
      ) {
        await patchTranslationSettings({ displayMode: normalized });
        return;
      }
      if (normalized === "settings" || normalized === "config") {
        openSettings("translation");
        return;
      }
      throw new Error(client.i18n.t(messages, "slash.invalidArgs", { arg: args.trim() }));
    },
  });

  return () => {
    disposed = true;
    unsubscribeSlot();
    unsubscribeStore();
    if (removeSlotProvider) {
      const remover = removeSlotProvider;
      removeSlotProvider = null;
      void remover();
    }
    if (nudgeRegistration) {
      const remove = nudgeRegistration;
      nudgeRegistration = null;
      void remove();
    }
    if (removeTransformer) {
      const remover = removeTransformer;
      removeTransformer = null;
      void remover();
    }
    if (removeComposerItem) {
      const remover = removeComposerItem;
      removeComposerItem = null;
      void remover();
    }
    void removeSlashCommand();
    void removeOpenSettingsCommand();
    void removeCycleCommand();
    void removeToggleCommand();
    void removeSettingsScreen();
    void removeRenderer();
    unbindVividCompat();
    unbindStore();
  };
}
