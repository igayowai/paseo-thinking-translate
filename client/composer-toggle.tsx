import { useTranslation } from "@getpaseo/plugin/client";
import { Toggle } from "@getpaseo/plugin/client/ui";
import { useCallback } from "react";
import { messages } from "./messages.ts";
import { patchTranslationSettings, useTranslationSettingsStore } from "./settings-store.ts";

export function ComposerTranslationToggle() {
  const { t } = useTranslation(messages);
  const { values, saving } = useTranslationSettingsStore();

  const handleToggle = useCallback(async ({ value }: { value: boolean }) => {
    await patchTranslationSettings({ enabled: value });
  }, []);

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
