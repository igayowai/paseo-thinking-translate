import type { TargetLanguage } from "../shared/settings.ts";
import { splitFencedCode } from "./text.ts";

export type LanguageDetection = TargetLanguage | "none" | "unknown";

const latinWords = {
  en: new Set("the this that these those is are was were will would could should have has had not an and with for from into of about it its we they you your our their can need must let then if before after because while when which how what but using use check test file".split(" ")),
  fr: new Set("les des une est sont dans avec pour nous vous ils elles cette ces sur que qui mais pas aussi faire être vérifier dois doit ce du aux il le la je j'ai française français bonjour".split(" ")),
  de: new Set("der die das den dem ein eine einer einen und ist sind mit für wir ihr ich sie nach aus auf nicht noch kann muss dass wenn weil dann aber über durch von zu im prüfen soll hallo deutsch".split(" ")),
  es: new Set("el los las una unos unas del para con que quien como pero porque esto esta este estoy están está son nosotros quiero necesito debería tengo hago hacer revisar dónde cómo cuando español hola".split(" ")),
} as const;

// Common characters whose glyphs differ between Simplified and Traditional Chinese.
const simplified = /[这该让还进过体统时实测线开关门间发后现对样应国与无个们为从说话认读写长边类数据异尝转译优选验术档层复检脑设计简难云网汉语处虑]/gu;
const traditional = /[這該讓還進過體統時實測線開關門間發後現對樣應國與無個們為從說話認讀寫長邊類數據異嘗轉譯優選驗術檔層複檢腦設計簡難雲網漢語處慮臺灣軟歡請電聽資訊葉覺習學協環]/gu;

function count(text: string, pattern: RegExp): number {
  return [...text.matchAll(pattern)].length;
}

function proseOnly(text: string): string {
  return splitFencedCode(text).filter(({ fenced }) => !fenced).map(({ text: prose }) => prose).join("\n")
    .replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, " ")
    .replace(/\b(?:[a-z][a-z\d+.-]*:\/\/|www\.)[^\s<>"'`]+/gi, " ")
    .replace(/(?<![\p{L}\p{N}])(?:[a-z]:[\\/]|(?:\.{1,2}|~)?[\\/])[^\s<>"'`)]*/giu, " ")
    .replace(/\b[\w.@+-]+(?:[\\/][\w.@+-]+)+/g, " ")
    .replace(/\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|json|yaml|yml|py|rs|rb|go|java|cs|cpp|css|scss|html|md|txt|toml|sh|sql|lock|svg|png|jpg|pdf)\b/gi, " ");
}

const codeStatements = [
  /^(?:const|let|var|val)\s+[\w$]+(?:\s*:[^=]+)?\s*=/,
  /^(?:async\s+)?(?:function|def|fn)\s+[\w$]+\s*\(/,
  /^(?:return|throw)\b.*;$/,
  /^(?:if|for|while|switch)\s*\(.*\)\s*\{/,
  /^(?:[\w$]+\.)*[\w$]+\([^)]*\)\s*;?$/,
  /^(?:import\s+[\w.]+|from\s+[\w.]+\s+import\s+[\w*, ]+)$/,
  /^import\s+.*['"][^'"]+['"]\s*;?$/,
];

function isBareCode(text: string): boolean {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const isStatement = (line: string) => codeStatements.some((pattern) => pattern.test(line));
  return lines.some(isStatement) &&
    lines.every((line) => isStatement(line) || /^(?:[{}[\](),;]+|\/\/.*|#.*)$/.test(line));
}

export function detectLanguage(text: string): LanguageDetection {
  if (isBareCode(text)) return "none";
  const prose = proseOnly(text).normalize("NFC");
  const letters = count(prose, /\p{L}/gu);
  if (!letters) return "none";

  const han = count(prose, /\p{Script=Han}/gu);
  const kana = count(prose, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu);
  const hangul = count(prose, /\p{Script=Hangul}/gu);
  if (hangul / letters >= 0.2) return "ko";
  if (kana / letters >= 0.09 || (kana >= 2 && han + kana > letters / 2)) return "ja";
  if (han / letters >= 0.4 && kana === 0) {
    return count(prose, traditional) > count(prose, simplified) ? "zh-TW" : "zh-CN";
  }
  if (count(prose, /\p{Script=Latin}/gu) < letters) return "unknown";

  const lower = prose.toLowerCase();
  const words = lower.match(/[\p{Script=Latin}]+(?:['’][\p{Script=Latin}]+)*/gu) ?? [];
  const scores = (Object.keys(latinWords) as (keyof typeof latinWords)[]).map((language) => ({
    language,
    score: words.filter((word) => latinWords[language].has(word.replaceAll("’", "'"))).length,
  }));
  scores.sort((a, b) => b.score - a.score);
  const [top, next] = scores;
  if (top.score < 2 || top.score <= next.score) return "unknown";
  if (top.language === "en" && /[^\x00-\x7f]/u.test(words.join(""))) return "unknown";
  return top.language;
}

export function isAlreadyTargetLanguage(text: string, targetLanguage: TargetLanguage): boolean {
  return detectLanguage(text) === targetLanguage;
}
