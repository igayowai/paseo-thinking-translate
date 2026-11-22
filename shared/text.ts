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
 * Extracts a clean single-line preview suitable for collapsed reasoning cards.
 */
export function extractPreviewLine(rawText: string, maxLength = 96): string {
  const singleLine = rawText
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/\s+/g, " ")
    .trim();
  if (!singleLine) return "";
  if (singleLine.length <= maxLength) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}
