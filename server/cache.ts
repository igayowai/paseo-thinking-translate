import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CacheStats } from "../shared/contracts.ts";
import { normalizeCacheBaseUrl, providerUsesContextHint, type ProviderKind, type TargetLanguage } from "../shared/settings.ts";
import { pluginDataDirectory } from "./storage.ts";
import { splitTranslationSource } from "./text.ts";

const MEMORY_LIMIT = 500;
const DISK_LIMIT = 1000;
const FLUSH_DELAY_MS = 350;
const LRU_FLUSH_DELAY_MS = 3000;
const LRU_FLUSH_THRESHOLD = 16;
const SNAPSHOT_TTL_MS = 10_000;
const MAX_DISK_BYTES = 16 * 1024 * 1024;

export interface CacheIdentity {
  text: string;
  targetLanguage: TargetLanguage;
  provider: ProviderKind;
  model: string;
  customPrompt: string;
  contextHint?: string;
  baseUrl?: string;
}

export interface CachedTranslation {
  translatedText: string;
  skipped: boolean;
  detectedLanguage?: string;
}

interface DiskSnapshot {
  entries: Map<string, CachedTranslation>;
  bytes: number;
}

export function makeCacheKey(input: CacheIdentity): string {
  const trimmed = input.text.trim();
  const text = input.provider === "azure-translator" || input.text.length === trimmed.length
    ? input.text
    : splitTranslationSource(input.text).map((fragment) => fragment.text).join("");
  return createHash("sha256").update(JSON.stringify([
    2, text, input.targetLanguage, input.provider, input.model, input.customPrompt,
    providerUsesContextHint(input.provider, input.model) ? input.contextHint ?? "" : "",
    normalizeCacheBaseUrl(input.baseUrl ?? ""),
  ])).digest("hex");
}

function isCacheEntry(entry: unknown): entry is [string, CachedTranslation] {
  if (!Array.isArray(entry) || entry.length !== 2) return false;
  const [key, value] = entry;
  return typeof key === "string" && /^[a-f0-9]{64}$/.test(key) && value !== null &&
    typeof value === "object" && typeof value.translatedText === "string" &&
    typeof value.skipped === "boolean" &&
    (value.detectedLanguage === undefined || typeof value.detectedLanguage === "string");
}

function put<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
}

export class TranslationCache {
  readonly #directory: string;
  readonly #file: string;
  readonly #memory = new Map<string, CachedTranslation>();
  readonly #diskKeys = new Set<string>();
  readonly #pending = new Map<string, CachedTranslation>();
  readonly #ready: Promise<void>;
  #writeQueue = Promise.resolve();
  #flushTimer: { timer: NodeJS.Timeout; delayMs: number } | undefined;
  #lruMoves = 0;
  #closePromise: Promise<void> | undefined;
  #snapshotCache: { snapshot: Promise<DiskSnapshot>; timer: NodeJS.Timeout } | undefined;
  #newestDiskKey: string | undefined;
  #version = 0;
  #persistedVersion = 0;
  #diskEntries = 0;
  #diskBytes = 0;
  #hits = 0;
  #misses = 0;

  constructor(dataDir = pluginDataDirectory()) {
    this.#directory = dataDir;
    this.#file = join(dataDir, "cache.json");
    this.#ready = this.#load();
  }

  #readDisk(): Promise<DiskSnapshot> {
    if (this.#closePromise) return this.#readSnapshot();
    if (this.#snapshotCache) return this.#snapshotCache.snapshot;
    const snapshot = this.#readSnapshot();
    const timer = setTimeout(() => this.#invalidateSnapshot(), SNAPSHOT_TTL_MS);
    this.#snapshotCache = { snapshot, timer: timer.unref() };
    return snapshot;
  }

  #invalidateSnapshot(): void {
    clearTimeout(this.#snapshotCache?.timer);
    this.#snapshotCache = undefined;
  }

  async #readSnapshot(): Promise<DiskSnapshot> {
    const entries = new Map<string, CachedTranslation>();
    try {
      const contents = await readFile(this.#file);
      const parsed: unknown = JSON.parse(contents.toString("utf8"));
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (isCacheEntry(entry)) put(entries, entry[0], entry[1], DISK_LIMIT);
        }
        return { entries, bytes: contents.length };
      }
    } catch {
      // Cache persistence is optional. A missing, corrupt, or unreadable file is a cold cache.
    }
    return { entries, bytes: 0 };
  }

  async #load(): Promise<void> {
    const { entries, bytes } = await this.#readDisk();
    for (const key of entries.keys()) {
      this.#diskKeys.add(key);
      this.#newestDiskKey = key;
    }
    this.#diskEntries = entries.size;
    this.#diskBytes = bytes;
  }

  #touchDisk(key: string): void {
    this.#diskKeys.delete(key);
    this.#diskKeys.add(key);
    this.#newestDiskKey = key;
    if (this.#diskKeys.size > DISK_LIMIT) {
      const oldest = this.#diskKeys.values().next();
      if (!oldest.done) {
        this.#diskKeys.delete(oldest.value);
        this.#pending.delete(oldest.value);
      }
    }
    this.#version += 1;
  }

  async get(key: string, options?: { readonly recordStats?: boolean }): Promise<CachedTranslation | undefined> {
    await this.#ready;
    let entry = this.#memory.get(key) ?? this.#pending.get(key);
    while (!entry && this.#diskKeys.has(key)) {
      const version = this.#persistedVersion;
      const { entries } = await this.#readDisk();
      entry = this.#memory.get(key) ?? this.#pending.get(key);
      if (version === this.#persistedVersion) {
        if (!entry && this.#diskKeys.has(key)) entry = entries.get(key);
        break;
      }
    }
    if (entry === undefined) {
      if (options?.recordStats !== false) this.#misses += 1;
      return undefined;
    }
    if (options?.recordStats !== false) this.#hits += 1;
    put(this.#memory, key, entry, MEMORY_LIMIT);
    if (!this.#closePromise && this.#newestDiskKey !== key && this.#diskKeys.has(key)) {
      this.#touchDisk(key);
      this.#lruMoves += 1;
      this.#scheduleFlush(this.#lruMoves >= LRU_FLUSH_THRESHOLD ? FLUSH_DELAY_MS : LRU_FLUSH_DELAY_MS);
    }
    return entry;
  }

  async set(key: string, entry: CachedTranslation): Promise<void> {
    await this.#ready;
    if (this.#closePromise) return;
    put(this.#memory, key, entry, MEMORY_LIMIT);
    this.#pending.set(key, entry);
    this.#touchDisk(key);
    this.#scheduleFlush(FLUSH_DELAY_MS);
    if (this.#pending.size >= MEMORY_LIMIT) await this.flush().catch(() => undefined);
  }

  #scheduleFlush(delayMs: number): void {
    if (this.#flushTimer && this.#flushTimer.delayMs <= delayMs) return;
    clearTimeout(this.#flushTimer?.timer);
    const timer = setTimeout(() => {
      void this.flush().catch(() => {
        // Keep serving the in-memory cache. The next change or close will retry persistence.
      });
    }, delayMs);
    this.#flushTimer = { timer: timer.unref(), delayMs };
  }

  async getStats(): Promise<CacheStats> {
    await this.#ready;
    return {
      memoryEntries: this.#memory.size,
      diskEntries: this.#diskEntries,
      hits: this.#hits,
      misses: this.#misses,
      diskBytes: this.#diskBytes,
    };
  }

  async clear(): Promise<void> {
    await this.#ready;
    this.#memory.clear();
    this.#diskKeys.clear();
    this.#pending.clear();
    this.#newestDiskKey = undefined;
    this.#hits = 0;
    this.#misses = 0;
    this.#version += 1;
    this.#invalidateSnapshot();
    await this.flush();
  }

  async flush(): Promise<void> {
    await this.#ready;
    clearTimeout(this.#flushTimer?.timer);
    this.#flushTimer = undefined;
    this.#lruMoves = 0;
    const write = this.#writeQueue.then(() => this.#persist());
    this.#writeQueue = write.catch(() => undefined);
    try {
      await write;
    } catch {
      throw new Error("Unable to save the translation cache.");
    }
  }

  async #persist(): Promise<void> {
    const version = this.#version;
    if (version === this.#persistedVersion) return;
    const keys = [...this.#diskKeys];
    const pending = new Map(this.#pending);
    const previous = keys.length > pending.size ? (await this.#readDisk()).entries : undefined;
    const retained: { key: string; json: string }[] = [];
    let bytes = 2;
    for (const key of keys.reverse()) {
      const entry = pending.get(key) ?? previous?.get(key);
      if (!entry) continue;
      const json = JSON.stringify([key, entry]);
      const size = Buffer.byteLength(json) + (retained.length > 0 ? 1 : 0);
      if (bytes + size > MAX_DISK_BYTES) break;
      retained.push({ key, json });
      bytes += size;
    }
    const contents = retained.length ? `[${retained.reverse().map(({ json }) => json).join(",")}]` : "";
    if (retained.length) {
      const temporary = join(this.#directory, `.cache-${randomUUID()}.tmp`);
      await mkdir(this.#directory, { recursive: true, mode: 0o700 });
      try {
        await writeFile(temporary, contents, { mode: 0o600, flag: "wx" });
        await rename(temporary, this.#file);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
      }
    } else {
      await rm(this.#file, { force: true });
    }
    for (const [key, value] of pending) {
      if (this.#pending.get(key) === value) this.#pending.delete(key);
    }
    const persistedKeys = new Set(retained.map(({ key }) => key));
    for (const key of keys) {
      if (!persistedKeys.has(key) && !this.#pending.has(key)) this.#diskKeys.delete(key);
    }
    this.#newestDiskKey = [...this.#diskKeys].at(-1);
    this.#persistedVersion = version;
    this.#invalidateSnapshot();
    this.#diskEntries = retained.length;
    this.#diskBytes = retained.length ? bytes : 0;
  }

  close(): Promise<void> {
    this.#invalidateSnapshot();
    return this.#closePromise ??= this.flush();
  }
}
