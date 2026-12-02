import { useTranslation } from "@getpaseo/plugin/client";
import { Toggle } from "@getpaseo/plugin/client/ui";
import { useCallback } from "react";
import { messages } from "./messages.ts";
import { useClientRuntime, useRuntimeSettingsStore } from "./runtime-context.tsx";

export function ComposerTranslationToggle() {
  const { t } = useTranslation(messages);
  const runtime = useClientRuntime();
  const { values, saving } = useRuntimeSettingsStore();

  const handleToggle = useCallback(
    async ({ value }: { value: boolean }) => {
      await runtime.settingsStore.patchTranslationSettings({ enabled: value });
    },
    [runtime.settingsStore],
  );

  return (
    <Toggle
      title={t("composer.toggleTitle")}
      icon="Languages"
      value={values.enabled}
      disabled={saving}
      onValueChange={handleToggle}
    />
  );
}
