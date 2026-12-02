import { nextMarkdownFence } from "../shared/text.ts";

interface TextFragment {
  text: string;
  fenced: boolean;
}

export function splitFencedCode(text: string): TextFragment[] {
  const fragments: TextFragment[] = [];
  let cursor = 0;
  let fence: string | undefined;
  for (const line of text.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)) {
    const next = nextMarkdownFence(line[0], fence);
    if (!fence && next) {
      if (line.index > cursor) fragments.push({ text: text.slice(cursor, line.index), fenced: false });
      cursor = line.index;
    } else if (fence && !next) {
      const end = line.index + line[0].length;
      fragments.push({ text: text.slice(cursor, end), fenced: true });
      cursor = end;
    }
    fence = next;
  }
  if (cursor < text.length) fragments.push({ text: text.slice(cursor), fenced: Boolean(fence) });
  return fragments;
}

export function splitTranslationSource(text: string): TextFragment[] {
  const fragments = splitFencedCode(text);
  const first = fragments[0];
  const last = fragments.at(-1);
  if (first && !first.fenced) first.text = first.text.trimStart();
  if (last && !last.fenced) last.text = last.text.trimEnd();
  return fragments;
}

/** Keeps separators outside upstream requests and avoids cutting surrogate pairs. */
export function splitTextByBudget(
  text: string,
  limit: number,
  cost: (character: string) => number = (character) => character.length,
): string[] {
  const chunks: string[] = [];
  let start = 0;
  let end = 0;
  let used = 0;
  let boundary = 0;
  let costAtBoundary = 0;
  for (const character of text) {
    const size = cost(character);
    if (used + size > limit) {
      const split = boundary > start && costAtBoundary >= limit / 2 ? boundary : end;
      chunks.push(text.slice(start, split));
      used = split === boundary ? used - costAtBoundary : 0;
      start = split;
      boundary = start;
    }
    used += size;
    end += character.length;
    if (/\s/u.test(character)) {
      boundary = end;
      costAtBoundary = used;
    }
  }
  if (end > start) chunks.push(text.slice(start));
  return chunks;
}
