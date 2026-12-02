import assert from "node:assert/strict";
import { test } from "node:test";
import { detectLanguage, isAlreadyTargetLanguage } from "../language-detect.ts";
import { collapseStrayParagraphBreaks, normalizeReasoningMarkdown, splitReasoningParagraphs } from "../../shared/text.ts";

const examples = {
  "zh-CN": "我需要检查这个文件，然后测试修改后的代码。",
  "zh-TW": "我需要檢查這個檔案，然後測試修改後的程式碼。",
  en: "I will check the configuration and then run the tests.",
  ja: "まず設定を確認してからテストを実行します。",
  ko: "먼저 구성 파일을 확인하고 수정한 코드를 테스트해야 합니다.",
  fr: "Je dois vérifier cette configuration et faire les tests.",
  de: "Ich muss die Konfiguration prüfen und dann den Test ausführen.",
  es: "Tengo que revisar la configuración y luego hacer las pruebas.",
} as const;

for (const [language, text] of Object.entries(examples)) {
  test(`detects ${language}`, () => assert.equal(detectLanguage(text), language));
}

test("uses prose rather than fenced code, inline code, URLs, and paths", () => {
  const englishCode = "const test = 'the file to check when we run the test';\n\n".repeat(80);
  const chineseCode = "const 中文标识符 = '我们检查这个文件并测试代码';\n\n".repeat(80);
  assert.equal(detectLanguage(`${examples["zh-CN"]}\n\n\`\`\`js\n${englishCode}\`\`\`\n\n\`this is the test configuration\` ./check/the/file.ts https://example.net/check/the/file`), "zh-CN");
  assert.equal(detectLanguage(`${examples.en}\n\n~~~~js\n${chineseCode}~~~\n~~~~\n\`\`未翻译的行内代码\`\` C:\\检查\\配置.txt`), "en");
  assert.equal(detectLanguage(`${examples.en}\n\n\`\`\`js\n${chineseCode}`), "en");
});

test("distinguishes Chinese variants and favors translating ambiguous or unsupported prose", () => {
  assert.equal(isAlreadyTargetLanguage(examples["zh-TW"], "zh-CN"), false);
  assert.equal(isAlreadyTargetLanguage(examples["zh-CN"], "zh-TW"), false);
  for (const language of ["fr", "de", "es"] as const) {
    assert.equal(isAlreadyTargetLanguage(examples[language], "en"), false);
  }
  assert.equal(detectLanguage("Configuration"), "unknown");
  assert.equal(detectLanguage("Vou analisar os arquivos antes de testar as alterações."), "unknown");
  assert.equal(detectLanguage("Я проверю конфигурацию."), "unknown");
});

test("identifies inputs without prose", () => {
  for (const text of [" ", "42 --- 👍", "`inline code`", "https://example.test/a ./src/a.ts file.ts", "```js\n// Check the response\nfoo();\n```", "const total = sum(items);\nconsole.log(total);"]) {
    assert.equal(detectLanguage(text), "none", text);
  }
});

test("recognizes English contractions and Chinese prose around technical identifiers", () => {
  assert.equal(detectLanguage("I’ll check the configuration, and we’ll verify that it’s correct."), "en");
  assert.equal(detectLanguage("检查 useThinkingTranslation、SettingsScreen、credential_destination 和 API_KEY_APPROVED_NAME。"), "zh-CN");
  assert.equal(detectLanguage("檢查 useThinkingTranslation、SettingsScreen、credential_destination 和 API_KEY_APPROVED_NAME。"), "zh-TW");
  assert.equal(detectLanguage("We will check the case-sensitive configuration."), "en");
});

test("requires Chinese variant evidence and leaves mixed prose eligible for translation", () => {
  assert.equal(detectLanguage("中心方法"), "unknown");
  assert.equal(detectLanguage("日本東京"), "unknown");
  assert.equal(detectLanguage("这這"), "unknown");
  const chinese = "我需要检查这个文件，然后测试修改后的代码。".repeat(3);
  assert.equal(detectLanguage(`${chinese} This is an English sentence and we should translate it.`), "unknown");
  assert.equal(detectLanguage(`${chinese} This is for you.`), "unknown");
  assert.equal(detectLanguage(`${chinese} Je dois vérifier cette configuration et faire les tests.`), "unknown");
});

test("recognizes a trailing blank paragraph separator only outside fenced code", () => {
  assert.deepEqual(splitReasoningParagraphs("First.\n"), { paragraphs: ["First."], trailingBreak: false });
  assert.deepEqual(splitReasoningParagraphs("First.\r\n \t\r\n\t"), { paragraphs: ["First."], trailingBreak: true });
  assert.deepEqual(splitReasoningParagraphs("\n    first() \t\n\tsecond()  \n\n"), {
    paragraphs: ["    first()\n\tsecond()"], trailingBreak: true,
  });
  const quoteFence = "> ````js\n> raw\n\n> ```\n\n> ````";
  assert.deepEqual(splitReasoningParagraphs(`${quoteFence}\n\nNext.\n`), {
    paragraphs: [quoteFence, "Next."], trailingBreak: false,
  });
  assert.equal(splitReasoningParagraphs(`${quoteFence.slice(0, -6)}\n\n`).trailingBreak, false);
});

test("repairs both emphasis boundaries while preserving quoted code fences", () => {
  const unchanged = "> ~~~~md\n> 点击**「保存配置」**后\n\n> ~~~~";
  const input = `${unchanged}\n\n点击**「保存配置」**后，按**“确认”**键并等待**‘完成’**提示`;
  const normalized = `${unchanged}\n\n点击 **「保存配置」** 后，按 **“确认”** 键并等待 **‘完成’** 提示`;
  assert.equal(normalizeReasoningMarkdown(input), normalized);
  assert.equal(collapseStrayParagraphBreaks(normalized), normalized.replace("\n> ~~~~\n\n", "\n> ~~~~\n"));
});
