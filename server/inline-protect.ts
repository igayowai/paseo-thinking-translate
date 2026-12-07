import { splitTextByBudget } from "./text.ts";

const BLOCK_PREFIX = /^[ \t]*(?:(?:[-*+]|\d+[.)]|#{1,6})(?:[ \t]+|$)|>[ \t]*)*/;
const SOFT_BREAK = /(?:\r\n|\r(?!\n)|(?<!\r)\n)(?!(?:[ \t]*>)*[ \t]*(?:[\r\n]|$|(?:[-*+]|\d+[.)]|#{1,6})(?=[ \t\r\n]|$)))/.source;
const PROTECTED_PART = new RegExp([
  // Match entire backtick runs across soft line breaks, stopping at paragraph breaks.
  /(?<!\x60)(\x60+)(?!\x60)/.source + "(?:" + /[^\r\n]/.source + "|" + SOFT_BREAK + ")*?(?<!\\x60)\\1(?!\\x60)",
  /(?:https?|file):\/\/(?:[^\s<>"'\x60()[\]]|\([^\s<>"'\x60()[\]]*\))+/i.source,
  /"(?:(?:[a-z]:)?[\\/]|\.{1,2}[\\/]|~\/)[^"\r\n]+"|'(?:(?:[a-z]:)?[\\/]|\.{1,2}[\\/]|~\/)[^'\r\n]+'/i.source,
  /(?<![\p{L}\p{N}])(?:[a-z]:[\\/]|\\\\)[^\s<>"'\x60)\]]+/iu.source,
  /(?<![\p{L}\p{N}._\\/-])(?:\.{1,2}[\\/]|~\/|[\\/])?[\p{L}\p{N}._-]+(?:[\\/][\p{L}\p{N}._-]+)+(?:#L\d+(?:-L?\d+)?)?/u.source,
  /(?<![\p{L}\p{N}._<\\/-])(?:\.{1,2}[\\/]|~\/|[\\/])[\p{L}\p{N}._-]+(?:#L\d+(?:-L?\d+)?)?/u.source,
  /(?<![\p{L}\p{N}\p{M}._/\\-])(?:\.env(?:\.[\p{L}\p{N}\p{M}_-]+)*|[\p{L}\p{N}\p{M}._-]+\.(?:[cm]?[jt]sx?|py[iw]?|rs|go|rb|php|java|kt|swift|c|cc|cpp|cxx|h|hpp|cs|sh|bash|zsh|fish|ps1|bat|cmd|sql|jsonc?|jsonl|ya?ml|toml|ini|conf|cfg|xml|html?|css|scss|mdx?|txt|lock))(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?(?![\p{L}\p{N}\p{M}_/\\-]|\.[\p{L}\p{N}\p{M}_-])/iu.source,
  /__PT_[\p{L}\p{N}_-]*/iu.source,
  /(?<ending>\r\n|\r|\n)/.source,
].join("|"), "giu");
const PLACEHOLDER = /(?<!_)__PT_\d+__(?!_)/g;

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
};
const HTML_ENTITIES: Readonly<Record<string, string>> = {
  lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: "\u00a0",
};
const OPEN_LINE = "<div>";
const CLOSE_LINE = "</div>";

export interface ProtectedChunk {
  html: string;
  leading: string;
  trailing: string;
  tokens: ReadonlyMap<string, string>;
}

interface ProtectedLine {
  original: string;
  ending: string;
  prefix: string;
  chunks: ProtectedChunk[];
}

export function protectLines(text: string, maxHtmlLength: number): ProtectedLine[] {
  const lines: ProtectedLine[] = [];
  let start = 0;
  let tokens: RegExpMatchArray[] = [];
  for (const part of text.matchAll(PROTECTED_PART)) {
    const ending = part.groups?.ending;
    if (!ending) {
      tokens.push(part);
      continue;
    }
    // Newlines inside a token stay in its original value and never reach Azure.
    lines.push(protectLine(text.slice(start, part.index), ending, tokens, start, maxHtmlLength));
    start = part.index + ending.length;
    tokens = [];
  }
  lines.push(protectLine(text.slice(start), "", tokens, start, maxHtmlLength));
  return lines;
}

function protectLine(
  line: string, ending: string, matches: RegExpMatchArray[], start: number, maxHtmlLength: number,
): ProtectedLine {
  const prefix = line.match(BLOCK_PREFIX)![0];
  const chunks: ProtectedChunk[] = [];
  const limit = maxHtmlLength - OPEN_LINE.length - CLOSE_LINE.length;
  let html = "";
  let tokens = new Map<string, string>();
  let index = 0;
  let cursor = prefix.length;

  const flush = () => {
    const leading = html.match(/^\s*/)![0];
    const trailing = html.slice(leading.length).match(/\s*$/)![0];
    const body = html.trim();
    if (html) chunks.push({ html: body ? OPEN_LINE + body + CLOSE_LINE : "", leading, trailing, tokens });
    html = "";
    tokens = new Map();
  };
  const add = (value: string) => {
    if (html.length + value.length > limit) flush();
    html += value;
  };
  const addProse = (prose: string) => {
    for (const piece of splitTextByBudget(prose, limit, (char) => HTML_ESCAPES[char]?.length ?? char.length)) {
      add(piece.replace(/[&<>"]/g, (char) => HTML_ESCAPES[char]));
    }
  };

  for (const token of matches) {
    const offset = token.index! - start;
    addProse(line.slice(cursor, offset));
    const id = "__PT_" + index++ + "__";
    add('<span class="notranslate">' + id + "</span>");
    tokens.set(id, token[0]);
    cursor = offset + token[0].length;
  }
  addProse(line.slice(cursor));
  flush();
  return { original: line, ending, prefix, chunks };
}

function decodeEntities(text: string): string {
  return text.replace(/&(#(?:\d+|x[0-9a-f]+)|lt|gt|amp|quot|apos|nbsp);/gi, (entity, code: string) => {
    code = code.toLowerCase();
    if (!code.startsWith("#")) return HTML_ENTITIES[code];
    const hex = code.startsWith("#x");
    const point = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
    return point > 0 && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff)
      ? String.fromCodePoint(point)
      : entity;
  });
}

export function restoreChunk(chunk: ProtectedChunk, translatedHtml: string): string | null {
  const html = translatedHtml.trim().replace(/^<div>([\s\S]*)<\/div>$/i, "$1");
  const remaining = new Map(chunk.tokens);
  let invalid = false;
  const restore = (id: string) => {
    const token = remaining.get(id);
    if (token === undefined) {
      invalid = true;
      return id;
    }
    remaining.delete(id);
    return token;
  };
  const parts = html.split(/(<span\b[^>]*>[^<]*<\/span\s*>)/gi);
  const restored = parts.map((part, index) => {
    if (index % 2 === 1) {
      const id = decodeEntities(part.replace(/^<span\b[^>]*>|<\/span\s*>$/gi, "")).trim();
      return restore(id);
    }
    const decoded = decodeEntities(part).replace(/[\r\n]+/g, " ");
    if (/<\/?span\b/i.test(part) || /__PT_/i.test(decoded.replace(PLACEHOLDER, ""))) invalid = true;
    return decoded.replace(PLACEHOLDER, restore);
  }).join("").trim();
  return invalid || remaining.size || !restored ? null : chunk.leading + restored + chunk.trailing;
}
