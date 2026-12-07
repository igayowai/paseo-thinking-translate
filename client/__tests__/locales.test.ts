import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const LOCALES_DIR = path.resolve(CURRENT_DIR, "..", "locales");

type LocaleMap = Map<string, string>;

function flattenResource(resource: unknown, prefix = ""): LocaleMap {
  assert.ok(
    resource !== null && typeof resource === "object" && !Array.isArray(resource),
    `Locale resource at "${prefix || "(root)"}" must be a plain object`,
  );
  const result: LocaleMap = new Map();
  for (const [key, value] of Object.entries(resource as Record<string, unknown>)) {
    assert.ok(key.length > 0, "Locale key must not be empty");
    assert.ok(!key.includes("."), `Locale key segment must not contain ".": ${key}`);
    assert.ok(
      !["__proto__", "constructor", "prototype"].includes(key),
      `Forbidden locale key segment: ${key}`,
    );
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      result.set(fullKey, value);
    } else {
      for (const [nestedKey, nestedValue] of flattenResource(value, fullKey)) {
        result.set(nestedKey, nestedValue);
      }
    }
  }
  return result;
}

function extractPlaceholders(template: string): string[] {
  const matches = [...template.matchAll(/{{-?\s*([^},\s]+)(?:[^}]*)}}/g)];
  return [...new Set(matches.map((match) => match[1]))].sort();
}

describe("client locale resources (en, zh-CN, ko)", () => {
  const readLocale = (locale: string) => flattenResource(JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, locale + ".json"), "utf8")));
  const en = readLocale("en");
  const locales = [["en", en], ["zh-CN", readLocale("zh-CN")], ["ko", readLocale("ko")]] as const;

  it("contains non-empty translations for all keys", () => {
    assert.ok(en.size > 0, "en.json must not be empty");
    for (const [locale, resource] of locales) {
      for (const [key, value] of resource) {
        assert.ok(value.trim().length > 0, `Empty ${locale} translation for key: ${key}`);
      }
    }
  });

  it("has exact key parity across all locales", () => {
    for (const [locale, resource] of locales.slice(1)) {
      assert.deepEqual([...resource.keys()].sort(), [...en.keys()].sort(), `Key mismatch in ${locale}`);
    }
  });

  it("matches every interpolation placeholder exactly across locales", () => {
    for (const [locale, resource] of locales.slice(1)) {
      for (const [key, enValue] of en) {
        const value = resource.get(key);
        assert.ok(value !== undefined, `Missing ${locale} key: ${key}`);
        assert.deepEqual(extractPlaceholders(value), extractPlaceholders(enValue), `Placeholder mismatch in ${locale}: ${key}`);
      }
    }
  });

  it("includes Wave 2 manual remaining, URL validation, and save fallback keys", () => {
    for (const requiredKey of [
      "card.translateRemainingAction",
      "settings.saveFailedFallback",
      "settings.provider.baseUrlInvalid",
    ]) {
      assert.ok(en.has(requiredKey), `Missing key in en.json: ${requiredKey}`);
    }
  });

  it("includes partial failure banner title and retry-failed action keys with matching count placeholder", () => {
    for (const [, resource] of locales) {
      assert.ok(resource.get("card.partialErrorTitle"));
      assert.ok(resource.get("card.retryFailedAction"));
      assert.deepEqual(extractPlaceholders(resource.get("card.partialErrorTitle")!), ["count"]);
      assert.deepEqual(extractPlaceholders(resource.get("card.retryFailedAction")!), []);
    }
  });

  it("includes Korean manifest metadata", () => {
    const manifest = JSON.parse(fs.readFileSync(path.resolve(LOCALES_DIR, "../../paseo-plugin.json"), "utf8"));
    assert.match(manifest.translations.ko.name, /[가-힣]/);
    assert.match(manifest.translations.ko.description, /[가-힣]/);
  });
});
