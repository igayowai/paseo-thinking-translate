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

describe("client locale resources (en.json & zh-CN.json)", () => {
  const enRaw = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, "en.json"), "utf8"));
  const zhRaw = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, "zh-CN.json"), "utf8"));
  const en = flattenResource(enRaw);
  const zhCN = flattenResource(zhRaw);

  it("contains non-empty translations for all keys", () => {
    assert.ok(en.size > 0, "en.json must not be empty");
    for (const [key, value] of en) {
      assert.ok(value.trim().length > 0, `Empty en.json translation for key: ${key}`);
    }
    for (const [key, value] of zhCN) {
      assert.ok(value.trim().length > 0, `Empty zh-CN.json translation for key: ${key}`);
    }
  });

  it("has exact key parity between en.json and zh-CN.json", () => {
    const unknownInZh = [...zhCN.keys()].filter((key) => !en.has(key));
    const missingInZh = [...en.keys()].filter((key) => !zhCN.has(key));
    assert.deepEqual(unknownInZh, [], `Unknown keys in zh-CN.json: ${unknownInZh.join(", ")}`);
    assert.deepEqual(missingInZh, [], `Missing keys in zh-CN.json: ${missingInZh.join(", ")}`);
  });

  it("matches every interpolation placeholder exactly across locales", () => {
    for (const [key, enValue] of en) {
      const zhValue = zhCN.get(key);
      assert.ok(zhValue !== undefined, `Missing zh-CN key: ${key}`);
      const enVars = extractPlaceholders(enValue);
      const zhVars = extractPlaceholders(zhValue);
      assert.deepEqual(
        zhVars,
        enVars,
        `Placeholder mismatch for "${key}": en=[${enVars.join(",")}] vs zh-CN=[${zhVars.join(",")}]`,
      );
    }
  });

  it("includes Wave 2 manual remaining, URL validation, and save fallback keys", () => {
    for (const requiredKey of [
      "card.translateRemainingAction",
      "settings.saveFailedFallback",
      "settings.provider.baseUrlInvalid",
    ]) {
      assert.ok(en.has(requiredKey), `Missing key in en.json: ${requiredKey}`);
      assert.ok(zhCN.has(requiredKey), `Missing key in zh-CN.json: ${requiredKey}`);
    }
  });

  it("includes partial failure banner title and retry-failed action keys with matching count placeholder", () => {
    for (const requiredKey of ["card.partialErrorTitle", "card.retryFailedAction"]) {
      const enVal = en.get(requiredKey);
      const zhVal = zhCN.get(requiredKey);
      assert.ok(enVal && enVal.trim().length > 0, `Missing/empty en.json key: ${requiredKey}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing/empty zh-CN.json key: ${requiredKey}`);
    }

    assert.deepEqual(extractPlaceholders(en.get("card.partialErrorTitle") ?? ""), ["count"]);
    assert.deepEqual(extractPlaceholders(zhCN.get("card.partialErrorTitle") ?? ""), ["count"]);
    assert.deepEqual(extractPlaceholders(en.get("card.retryFailedAction") ?? ""), []);
    assert.deepEqual(extractPlaceholders(zhCN.get("card.retryFailedAction") ?? ""), []);
  });
});
