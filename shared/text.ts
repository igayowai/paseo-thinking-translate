export interface SplitParagraphsResult {
  /** Paragraphs delimited by blank lines outside fenced code blocks. */
  readonly paragraphs: readonly string[];
  /** True when the input ends with a paragraph separator (blank line outside a code fence). */
  readonly trailingBreak: boolean;
}

const FENCE_RE = /^\s*(`{3,}|~{3,})/;

/**
 * Splits reasoning text into paragraph blocks while keeping fenced code blocks intact.
 * Runtime-neutral and deterministic so both client streaming segmentation and server chunking agree.
 */
export function splitReasoningParagraphs(rawText: string): SplitParagraphsResult {
  const normalized = rawText.replace(/\r\n?/g, "\n");
  if (!normalized.trim()) {
    return { paragraphs: [], trailingBreak: false };
  }

  const lines = normalized.split("\n");
  const paragraphs: string[] = [];
  let buffer: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let trailingBreak = false;

  const flush = () => {
    const joined = buffer.join("\n").trim();
    if (joined.length > 0) {
      paragraphs.push(joined);
    }
    buffer = [];
  };

  for (const line of lines) {
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const char = marker[0] as "`" | "~";
      if (fenceChar === null) {
        fenceChar = char;
        fenceLen = marker.length;
      } else if (fenceChar === char && marker.length >= fenceLen && line.trim() === marker) {
        fenceChar = null;
        fenceLen = 0;
      }
      buffer.push(line);
      trailingBreak = false;
      continue;
    }

    if (fenceChar === null && line.trim() === "") {
      if (buffer.length > 0) {
        flush();
        trailingBreak = true;
      }
      continue;
    }

    buffer.push(line);
    trailingBreak = false;
  }

  if (buffer.length > 0) {
    flush();
  }

  return { paragraphs, trailingBreak };
}

/**
 * Splits streaming reasoning text into stable completed paragraphs and an optional live tail paragraph.
 */
export function partitionStreamingParagraphs(
  rawText: string,
  phase: "streaming" | "complete",
): { readonly completed: readonly string[]; readonly active: string | null } {
  const { paragraphs, trailingBreak } = splitReasoningParagraphs(rawText);
  if (paragraphs.length === 0) {
    return { completed: [], active: null };
  }
  if (phase === "complete" || trailingBreak) {
    return { completed: paragraphs, active: null };
  }
  return {
    completed: paragraphs.slice(0, -1),
    active: paragraphs[paragraphs.length - 1] ?? null,
  };
}

/**
 * Extracts a clean single-line preview suitable for collapsed reasoning cards,
 * stripping common Markdown formatting (bold, italic, inline code, headings, bullets).
 */
export function extractPreviewLine(rawText: string, maxLength = 96): string {
  const singleLine = rawText
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\s*\n+\s*/g, " · ")
    .replace(/\s+/g, " ")
    .trim();
  if (!singleLine) return "";
  if (singleLine.length <= maxLength) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

/**
 * Normalizes reasoning Markdown (including GPT bold step summaries and CJK punctuation
 * around emphasis markers) while keeping fenced code blocks untouched.
 */
export function normalizeReasoningMarkdown(rawText: string): string {
  const normalized = rawText.replace(/\r\n?/g, "\n");
  if (!normalized) return "";

  const lines = normalized.split("\n");
  const out: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const char = marker[0] as "`" | "~";
      if (fenceChar === null) {
        fenceChar = char;
        fenceLen = marker.length;
      } else if (fenceChar === char && marker.length >= fenceLen && line.trim() === marker) {
        fenceChar = null;
        fenceLen = 0;
      }
      out.push(line);
      continue;
    }

    if (fenceChar !== null) {
      out.push(line);
      continue;
    }

    // Repair CommonMark CJK bold right-flanking edge case:
    // e.g. "**说明（补充）**后续" -> "**说明（补充）** 后续"
    const fixed = line.replace(
      /(\*\*[^*\n]*[）)】」』》〉。，、：；！？"']\*\*)([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}A-Za-z0-9])/gu,
      "$1 $2",
    );
    out.push(fixed);
  }

  return out.join("\n");
}

/**
 * Collapses stray blank lines outside fenced code blocks inside a single translated paragraph.
 * Keeps single-paragraph translations strictly 1:1 with source paragraphs so downstream renderers
 * (such as Vivid Activity's numbered step list) do not split one step into multiple steps.
 */
export function collapseStrayParagraphBreaks(rawText: string): string {
  const normalized = rawText.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";

  const lines = normalized.split("\n");
  const out: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const char = marker[0] as "`" | "~";
      if (fenceChar === null) {
        fenceChar = char;
        fenceLen = marker.length;
      } else if (fenceChar === char && marker.length >= fenceLen && line.trim() === marker) {
        fenceChar = null;
        fenceLen = 0;
      }
      out.push(line);
      continue;
    }

    if (fenceChar === null && line.trim() === "") {
      continue;
    }

    out.push(line);
  }

  return out.join("\n").trim();
}

const REASONING_KEY_SAMPLE = 64 * 1024;

function fnv1aUtf16(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

/**
 * Stable fold key matching vivid-activity's reasoningKey(text) algorithm
 * so folded reasoning items can be seamlessly yielded to vivid-activity.
 */
export function reasoningFoldKey(text: string): string {
  const half = REASONING_KEY_SAMPLE / 2;
  const sample =
    text.length <= REASONING_KEY_SAMPLE ? text : text.slice(0, half) + text.slice(-half);
  return `r:${text.length.toString(36)}:${fnv1aUtf16(sample)}`;
}
