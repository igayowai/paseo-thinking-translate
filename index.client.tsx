import type { PluginCleanup } from "@getpaseo/plugin";
import type {
  PluginClientContext,
  PluginSurfaceProps,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { z } from "zod";
import { ComposerTranslationToggle } from "./client/composer-toggle.tsx";
import {
  createContributionSyncController,
  type ContributionSyncController,
} from "./client/contribution-sync.ts";
import { EmbeddedThinkingBody } from "./client/embedded-thinking-body.tsx";
import { messages } from "./client/messages.ts";
import {
  canUseSlotForInstance,
  getReasoningBodySlotRegistry,
  trackLocalSlotInstance,
  type ReasoningBodySlotProps,
} from "./client/reasoning-slot.ts";
import { ClientRuntimeProvider, createClientRuntime } from "./client/runtime-context.tsx";
import { TranslationSettingsScreen } from "./client/settings-screen.tsx";
import { ThinkingCard } from "./client/thinking-card.tsx";
import {
  THINKING_TRANSLATE_KIND,
  THINKING_TRANSLATE_VERSION,
  thinkingTranslateItemSchema,
  type ThinkingTranslateItemData,
} from "./shared/contracts.ts";
import { DISPLAY_MODES, type DisplayMode } from "./shared/settings.ts";

const PROVIDER_ID = "paseo-thinking-translate" as const;
const nudgeSchema = z.object({});
const EmptyNudge = () => null;

function nextDisplayMode(current: DisplayMode): DisplayMode {
  const idx = DISPLAY_MODES.indexOf(current);
  return DISPLAY_MODES[(idx + 1) % DISPLAY_MODES.length];
}

export default function contribute(client: PluginClientContext) {
  let disposed = false;
  let nudgeRegistration: PluginCleanup | null = null;
  let contributionSync: ContributionSyncController | null = null;

  // Toggle a dummy renderer registration so Paseo's projection snapshot actually changes
  // even under React 19 batching (avoiding add+remove in the same synchronous tick).
  const nudge = () => {
    if (disposed || !contributionSync?.hasActiveTransformer()) return;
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
  const runtime = createClientRuntime(client, { onFoldKeysChanged: nudge });
  const untrackLocalInstance = trackLocalSlotInstance(
    PROVIDER_ID,
    runtime.instanceId,
    runtime.hostId,
  );

  // Bind each UI surface once per contribute(client) call so components strictly use
  // this host's isolated runtime (RPC client, settings store, caches, and Vivid state).
  const BoundThinkingCard = (props: PluginTimelineItemProps<ThinkingTranslateItemData>) => (
    <ClientRuntimeProvider runtime={runtime}>
      <ThinkingCard {...props} />
    </ClientRuntimeProvider>
  );

  const BoundEmbeddedThinkingBody = (props: ReasoningBodySlotProps) => {
    if (
      !canUseSlotForInstance(slotRegistry, {
        providerId: PROVIDER_ID,
        hostId: runtime.hostId,
        instanceId: runtime.instanceId,
      })
    ) {
      return props.renderDefault();
    }
    return (
      <ClientRuntimeProvider runtime={runtime}>
        <EmbeddedThinkingBody {...props} />
      </ClientRuntimeProvider>
    );
  };

  const BoundComposerToggle = () => (
    <ClientRuntimeProvider runtime={runtime}>
      <ComposerTranslationToggle />
    </ClientRuntimeProvider>
  );

  const BoundSettingsScreen = (props: PluginSurfaceProps) => (
    <ClientRuntimeProvider runtime={runtime}>
      <TranslationSettingsScreen {...props} />
    </ClientRuntimeProvider>
  );

  const removeRenderer = client.addTimelineRenderer({
    kind: THINKING_TRANSLATE_KIND,
    version: THINKING_TRANSLATE_VERSION,
    schema: thinkingTranslateItemSchema,
    Component: BoundThinkingCard,
  });

  // Dynamic contributions:
  // - Gate startup behind `isLoaded` so we never register or auto-translate before real host
  //   settings arrive.
  // - When vivid-activity hosts the reasoning body slot safely for this instance and
  //   respectVividFold is on, mount EmbeddedThinkingBody inside Vivid's slot and unregister
  //   our standalone transformer so Vivid keeps native turn folding and step rails.
  // - When Vivid slot is unavailable (including multi-host v1 fallback) or respectVividFold
  //   is off, register our host-isolated standalone transformer and render ThinkingCard.
  const syncController = createContributionSyncController({
    getValues: () => runtime.settingsStore.getSnapshot().values,
    isLoaded: () => runtime.settingsStore.getSnapshot().loaded,
    slotRegistry,
    providerId: PROVIDER_ID,
    hostId: runtime.hostId,
    instanceId: runtime.instanceId,
    registerSlotProvider: () =>
      slotRegistry.registerProvider({
        id: PROVIDER_ID,
        priority: 10,
        hostId: runtime.hostId,
        instanceId: runtime.instanceId,
        Component: BoundEmbeddedThinkingBody,
      }),
    registerTransformer: () =>
      client.addTimelineTransformer({
        id: "thinking-translate",
        query: { itemType: "reasoning" },
        transform: ({ item, phase }) => {
          const current = runtime.settingsStore.getSnapshot().values;
          if (
            phase !== "streaming" &&
            current.respectVividFold &&
            runtime.vividCompat.shouldYieldToVividFold(item.text)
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
      }),
    registerComposerItem: () =>
      client.addComposerItem({
        id: "thinking-translate-toggle",
        Component: BoundComposerToggle,
      }),
    nudge,
  });
  contributionSync = syncController;

  syncController.sync();
  const unsubscribeStore = runtime.settingsStore.subscribe(syncController.sync);

  const removeSettingsScreen = client.addSettingsScreen({
    id: "translation",
    title: messages.message("settings.title"),
    icon: "Languages",
    Component: BoundSettingsScreen,
  });

  const removeToggleCommand = client.addCommandCenterItem({
    id: "toggle-translation",
    title: messages.message("commands.toggleTitle"),
    icon: "Languages",
    keywords: ["thinking", "translate", "toggle", "reasoning", "翻译", "思考"],
    context: "global",
    async onSelect() {
      const current = runtime.settingsStore.getSnapshot().values.enabled;
      await runtime.settingsStore.patchTranslationSettings({ enabled: !current });
    },
  });

  const removeCycleCommand = client.addCommandCenterItem({
    id: "cycle-display-mode",
    title: messages.message("commands.cycleDisplayTitle"),
    icon: "Columns2",
    keywords: ["thinking", "translate", "bilingual", "original", "双语", "译文", "原文"],
    context: "global",
    async onSelect() {
      const current = runtime.settingsStore.getSnapshot().values.displayMode;
      await runtime.settingsStore.patchTranslationSettings({
        displayMode: nextDisplayMode(current),
      });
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
        const current = runtime.settingsStore.getSnapshot().values.enabled;
        await runtime.settingsStore.patchTranslationSettings({ enabled: !current });
        return;
      }
      if (normalized === "on") {
        await runtime.settingsStore.patchTranslationSettings({ enabled: true });
        return;
      }
      if (normalized === "off") {
        await runtime.settingsStore.patchTranslationSettings({ enabled: false });
        return;
      }
      if (normalized === "auto" || normalized === "manual") {
        await runtime.settingsStore.patchTranslationSettings({ enabled: true, mode: normalized });
        return;
      }
      if (
        normalized === "translated" ||
        normalized === "bilingual" ||
        normalized === "original"
      ) {
        await runtime.settingsStore.patchTranslationSettings({ displayMode: normalized });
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
    unsubscribeStore();
    syncController.dispose();
    untrackLocalInstance();
    if (nudgeRegistration) {
      const remove = nudgeRegistration;
      nudgeRegistration = null;
      void remove();
    }
    void removeSlashCommand();
    void removeOpenSettingsCommand();
    void removeCycleCommand();
    void removeToggleCommand();
    void removeSettingsScreen();
    void removeRenderer();
    runtime.dispose();
  };
}
