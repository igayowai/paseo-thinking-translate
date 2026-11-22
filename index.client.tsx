import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ComposerTranslationToggle } from "./client/composer-toggle.tsx";
import { messages } from "./client/messages.ts";
import { TranslationSettingsScreen } from "./client/settings-screen.tsx";
import {
  bindSettingsStore,
  getSettingsStoreSnapshot,
  patchTranslationSettings,
  subscribeSettingsStore,
} from "./client/settings-store.ts";
import { ThinkingCard } from "./client/thinking-card.tsx";
import {
  THINKING_TRANSLATE_KIND,
  THINKING_TRANSLATE_VERSION,
  thinkingTranslateItemSchema,
} from "./shared/contracts.ts";
import { DISPLAY_MODES, type DisplayMode } from "./shared/settings.ts";

function nextDisplayMode(current: DisplayMode): DisplayMode {
  const idx = DISPLAY_MODES.indexOf(current);
  return DISPLAY_MODES[(idx + 1) % DISPLAY_MODES.length];
}

export default function contribute(client: PluginClientContext) {
  const unbindStore = bindSettingsStore(client);

  const removeRenderer = client.addTimelineRenderer({
    kind: THINKING_TRANSLATE_KIND,
    version: THINKING_TRANSLATE_VERSION,
    schema: thinkingTranslateItemSchema,
    Component: ThinkingCard,
  });

  // Dynamic timeline transformer: unregistering when disabled lets Paseo rebuild its
  // projection and seamlessly yield reasoning blocks back to vivid-activity or native UI.
  let removeTransformer: PluginCleanup | null = null;
  let removeComposerItem: PluginCleanup | null = null;

  const syncDynamicContributions = () => {
    const { values } = getSettingsStoreSnapshot();

    if (values.enabled && !removeTransformer) {
      removeTransformer = client.addTimelineTransformer({
        id: "thinking-translate",
        query: { itemType: "reasoning" },
        transform: ({ item, phase }) => ({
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
        }),
      });
    } else if (!values.enabled && removeTransformer) {
      const remover = removeTransformer;
      removeTransformer = null;
      void remover();
    }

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
    unsubscribeStore();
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
    unbindStore();
  };
}
