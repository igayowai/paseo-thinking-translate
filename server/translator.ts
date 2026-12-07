import { setTimeout as delay } from "node:timers/promises";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type {
  TranslationRequestInput, TranslationStreamEvent, TranslationTestConnectionOutput, TranslationTranslateOutput,
  translationLookupCacheRpc, translationTestConnectionRpc,
} from "../shared/contracts.ts";
import {
  canonicalCredentialDestination, computeTranslationProfileFingerprint, defaultBaseUrlForProvider,
  defaultModelForProvider, isEnvVarApprovedForDestination, isLocalEndpointUrl, PROVIDER_PRESETS, providerUsesContextHint,
  type ProviderKind, type TargetLanguage, type TranslationSettingsValues,
} from "../shared/settings.ts";
import { makeCacheKey, TranslationCache } from "./cache.ts";
import { CredentialStore } from "./credentials.ts";
import { detectLanguage } from "./language-detect.ts";
import { streamProvider, TranslationError, type ProviderRequest } from "./providers.ts";
import { splitFencedCode, splitTextByBudget, splitTranslationSource } from "./text.ts";

const TEXT_LIMIT = 4000;
const MAX_RETRIES = 2;

type Success = Extract<TranslationTranslateOutput, { ok: true }>;
type Failure = Extract<TranslationTranslateOutput, { ok: false }>;
type ConnectionOverrides = RpcInput<typeof translationTestConnectionRpc>;
type CacheLookupResults = RpcOutput<typeof translationLookupCacheRpc>["results"];

export function isApprovedSavedEnvVar(
  savedSettings: TranslationSettingsValues,
  targetProvider: ProviderKind,
  targetBaseUrl: string,
  targetEnvVar: string,
): boolean {
  const savedDestination = canonicalCredentialDestination(savedSettings.provider, savedSettings.baseUrl);
  const targetDestination = canonicalCredentialDestination(targetProvider, targetBaseUrl);
  return Boolean(
    savedDestination && targetDestination === savedDestination &&
    targetEnvVar.trim() === savedSettings.apiKeyEnvVar.trim() &&
    isEnvVarApprovedForDestination({
      provider: savedSettings.provider,
      baseUrl: savedSettings.baseUrl,
      apiKeyEnvVar: savedSettings.apiKeyEnvVar,
      approvedDestination: savedSettings.apiKeyEnvVarDestination,
      approvedEnvVarName: savedSettings.apiKeyEnvVarApprovedName,
    }),
  );
}

// React Native contributes older global AbortSignal types to the shared TypeScript project.
const NodeAbortSignal = AbortSignal as typeof AbortSignal & { any(signals: AbortSignal[]): AbortSignal };

interface Subscriber {
  receive?: (delta: string, fullText: string) => void;
  finish: (result: TranslationTranslateOutput) => void;
}

interface SharedTranslation {
  controller: AbortController;
  subscribers: Set<Subscriber>;
  text: string;
  finished: boolean;
  cancelledBySettings?: true;
}

function cancelled(): TranslationError {
  return new TranslationError("aborted", "Translation was cancelled.");
}

function disabled(): TranslationError {
  return new TranslationError("disabled", "Thinking translation is disabled.");
}

function failure(error: unknown, signal?: AbortSignal): Failure {
  const safe = signal?.aborted ? cancelled() : error instanceof TranslationError ? error
    : new TranslationError("upstream_error", "Unable to complete the translation.");
  return { ok: false, code: safe.code, message: safe.message, retryable: safe.retryable, statusCode: safe.statusCode };
}

class RequestSemaphore {
  #active = 0;
  readonly #waiting = new Set<() => void>();
  #limit: number;

  constructor(limit: number) {
    this.#limit = limit;
  }

  update(limit: number): void {
    this.#limit = limit;
    this.#drain();
  }

  #drain(): void {
    for (const waiter of this.#waiting) {
      if (this.#active >= this.#limit) break;
      waiter();
    }
  }

  acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(cancelled());
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.#waiting.delete(waiter);
        reject(cancelled());
      };
      const waiter = () => {
        this.#waiting.delete(waiter);
        signal.removeEventListener("abort", abort);
        this.#active += 1;
        resolve(() => {
          this.#active -= 1;
          this.#drain();
        });
      };
      this.#waiting.add(waiter);
      signal.addEventListener("abort", abort, { once: true });
      this.#drain();
    });
  }
}

interface TranslationPiece {
  text: string;
  fenced?: boolean;
}

function translationPieces(text: string): TranslationPiece[] {
  return splitTranslationSource(text).flatMap((fragment): TranslationPiece[] =>
    fragment.fenced || fragment.text.length <= TEXT_LIMIT
      ? [fragment]
      : splitTextByBudget(fragment.text, TEXT_LIMIT).map((part) => ({ text: part })),
  );
}

interface Observer {
  start: (fromCache: boolean) => void;
  receive?: Subscriber["receive"];
}

export class Translator {
  readonly #credentials: CredentialStore;
  readonly #cache: TranslationCache;
  readonly #fetch?: typeof fetch;
  readonly #semaphore: RequestSemaphore;
  readonly #inFlight = new Map<string | symbol, SharedTranslation>();
  readonly #active = new Set<Promise<unknown>>();
  readonly #lifetime = new AbortController();
  #settings: TranslationSettingsValues;
  #settingsReady: boolean;
  #disposal: Promise<void> | undefined;

  constructor({ settings, settingsReady = true, cache, credentials, fetch: fetcher }: {
    settings: TranslationSettingsValues;
    settingsReady?: boolean;
    cache: TranslationCache;
    credentials: CredentialStore;
    fetch?: typeof fetch;
  }) {
    this.#settings = settings;
    this.#settingsReady = settingsReady;
    this.#cache = cache;
    this.#credentials = credentials;
    this.#fetch = fetcher;
    this.#semaphore = new RequestSemaphore(settings.maxConcurrency);
  }

  updateSettings(settings: TranslationSettingsValues, settingsReady = true): void {
    this.#settings = settings;
    this.#settingsReady = settingsReady;
    if (!settings.enabled || !settingsReady) {
      for (const job of this.#inFlight.values()) {
        job.cancelledBySettings = true;
        job.controller.abort();
      }
      this.#inFlight.clear();
    }
    this.#semaphore.update(settings.maxConcurrency);
  }

  #ensureEnabled(): void {
    if (!this.#settings.enabled || !this.#settingsReady) throw disabled();
  }

  async streamTranslate(input: TranslationRequestInput, { push, signal }: {
    push: (event: TranslationStreamEvent) => void | Promise<void>;
    signal: AbortSignal;
  }): Promise<void> {
    const delivery = new AbortController();
    const subscriberSignal = NodeAbortSignal.any([signal, delivery.signal, this.#lifetime.signal]);
    let pending = Promise.resolve();
    const send = (event: TranslationStreamEvent) => {
      pending = pending.then(async () => {
        if (!subscriberSignal.aborted) await push(event);
      }).catch(() => delivery.abort());
    };
    const result = await this.#translate(input, subscriberSignal, {
      start: (fromCache) => send({ type: "started", fromCache }),
      receive: input.streamDeltas === false ? undefined : (delta, fullText) => send({ type: "delta", delta, fullText }),
    });
    if (result.ok) {
      const { ok: _ok, ...done } = result;
      send({ type: "done", ...done });
    } else {
      const { ok: _ok, ...error } = result;
      send({ type: "error", ...error });
    }
    await new Promise<void>((resolve) => {
      const finish = () => {
        subscriberSignal.removeEventListener("abort", finish);
        resolve();
      };
      if (subscriberSignal.aborted) finish();
      else subscriberSignal.addEventListener("abort", finish, { once: true });
      void pending.then(finish);
    });
  }

  translateOnce(input: TranslationRequestInput, signal?: AbortSignal): Promise<TranslationTranslateOutput> {
    return this.#translate(input, signal);
  }

  async #translate(input: TranslationRequestInput, signal?: AbortSignal, observer?: Observer): Promise<TranslationTranslateOutput> {
    try {
      if (this.#lifetime.signal.aborted || signal?.aborted) throw cancelled();
      this.#ensureEnabled();
      const started = performance.now();
      const settings = this.#settings;
      const text = input.text;
      const targetLanguage = input.targetLanguage ?? settings.targetLanguage;
      const detection = detectLanguage(text.trim());
      const detectedLanguage = detection === "none" || detection === "unknown" ? undefined : detection;
      const skipReason = detection === "none" ? "empty" : settings.skipSameLanguage && detection === targetLanguage ? "same_language" : undefined;
      const configFingerprint = computeTranslationProfileFingerprint(settings);
      const success = (data: Pick<Success, "translatedText" | "skipped" | "fromCache" | "detectedLanguage" | "skipReason">, complete = true): Success => ({
        ok: true, provider: settings.provider, model: settings.model, latencyMs: performance.now() - started,
        configFingerprint, complete, ...data,
      });
      if (skipReason) {
        observer?.start(false);
        return success({ translatedText: input.text, skipped: true, skipReason, fromCache: false, detectedLanguage });
      }

      const key = makeCacheKey({ ...settings, text, targetLanguage, contextHint: input.contextHint });
      const inFlightKey = input.forceRefresh ? Symbol() : JSON.stringify([
        key, configFingerprint, this.#credentials.getRevision(), settings.apiKeyEnvVar,
        settings.apiKeyEnvVarDestination, settings.apiKeyEnvVarApprovedName,
      ]);
      let job = this.#inFlight.get(inFlightKey);
      if (!job && settings.cacheEnabled && !input.forceRefresh) {
        const cached = await this.#cache.get(key);
        if (this.#lifetime.signal.aborted || signal?.aborted) throw cancelled();
        this.#ensureEnabled();
        job = this.#inFlight.get(inFlightKey);
        if (!job && cached) {
          observer?.start(true);
          return success({ ...cached, fromCache: true });
        }
      }

      observer?.start(false);
      if (!job) {
        const shared: SharedTranslation = { controller: new AbortController(), subscribers: new Set(), text: "", finished: false };
        this.#inFlight.set(inFlightKey, shared);
        this.#track(Promise.resolve().then(async () => {
          let result: TranslationTranslateOutput;
          try {
            const complete = await this.#run(shared, text, targetLanguage, settings, input.contextHint);
            const entry = { translatedText: shared.text, skipped: false, detectedLanguage };
            if (shared.controller.signal.aborted) throw cancelled();
            if (complete && settings.cacheEnabled) await this.#cache.set(key, entry);
            if (shared.controller.signal.aborted) throw cancelled();
            result = success({ ...entry, fromCache: false }, complete);
          } catch (error) {
            result = shared.cancelledBySettings ? failure(disabled()) : failure(error, shared.controller.signal);
          }
          shared.finished = true;
          this.#forget(inFlightKey, shared);
          for (const subscriber of shared.subscribers) subscriber.finish(result);
        }));
        job = shared;
      }
      return this.#subscribe(inFlightKey, job, signal, observer?.receive);
    } catch (error) {
      return failure(error, signal);
    }
  }

  #forget(key: string | symbol, shared: SharedTranslation): void {
    if (this.#inFlight.get(key) === shared) this.#inFlight.delete(key);
  }

  #track<T>(promise: Promise<T>): Promise<T> {
    this.#active.add(promise);
    void promise.then(() => this.#active.delete(promise), () => this.#active.delete(promise));
    return promise;
  }

  #subscribe(key: string | symbol, job: SharedTranslation, signal?: AbortSignal, receive?: Subscriber["receive"]): Promise<TranslationTranslateOutput> {
    return new Promise((resolve) => {
      const abort = () => subscriber.finish(failure(cancelled()));
      const subscriber: Subscriber = {
        receive,
        finish: (result) => {
          signal?.removeEventListener("abort", abort);
          job.subscribers.delete(subscriber);
          if (!job.finished && job.subscribers.size === 0) {
            this.#forget(key, job);
            job.controller.abort();
          }
          resolve(result);
        },
      };
      job.subscribers.add(subscriber);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      else if (job.text) receive?.(job.text, job.text);
    });
  }

  #providerKey(
    provider: ProviderRequest["provider"],
    baseUrl: string,
    destination: string | null,
    apiKeyEnvVar: string,
    allowEnv: boolean,
  ): string | null {
    if (provider === "google-free") return null;
    try {
      const apiKey = this.#credentials.resolveApiKey({ destination, apiKeyEnvVar, allowEnv });
      if (apiKey || !destination || (provider === "openai-compatible" && isLocalEndpointUrl(baseUrl))) return apiKey;
      throw new TranslationError(
        "not_configured",
        allowEnv
          ? "No API key is configured for this translation destination."
          : "No API key is approved for this translation destination.",
      );
    } catch (error) {
      if (error instanceof TranslationError) throw error;
      throw new TranslationError("not_configured", "Unable to read the translation API key.");
    }
  }

  async #run(shared: SharedTranslation, text: string, targetLanguage: TargetLanguage, settings: TranslationSettingsValues, contextHint?: string): Promise<boolean> {
    const signal = NodeAbortSignal.any([shared.controller.signal, this.#lifetime.signal]);
    if (signal.aborted) throw cancelled();
    const destination = canonicalCredentialDestination(settings.provider, settings.baseUrl);
    const allowEnv = isApprovedSavedEnvVar(settings, settings.provider, settings.baseUrl, settings.apiKeyEnvVar);
    const apiKey = this.#providerKey(settings.provider, settings.baseUrl, destination, settings.apiKeyEnvVar, allowEnv);
    const emit = (delta: string) => {
      if (!delta) return;
      if (signal.aborted) throw cancelled();
      shared.text += delta;
      for (const subscriber of shared.subscribers) subscriber.receive?.(delta, shared.text);
    };
    let allPiecesComplete = true;
    const azure = settings.provider === "azure-translator";
    // Azure must see whole lines so it can protect tokens before splitting a long line.
    for (const piece of azure ? splitFencedCode(text) : translationPieces(text)) {
      const source = azure ? piece.text : piece.text.trim();
      if (!source.trim() || piece.fenced) {
        emit(piece.text);
        continue;
      }
      const offset = piece.text.indexOf(source);
      let prefix = piece.text.slice(0, offset);
      const request = { ...settings, text: source, targetLanguage, apiKey, contextHint, signal };
      for (let retries = 0; ; retries += 1) {
        let attemptEmitted = false;
        try {
          const complete = await this.#request(request, settings.timeoutMs, (delta) => {
            emit(prefix + delta);
            attemptEmitted = true;
            prefix = "";
          });
          allPiecesComplete &&= complete;
          break;
        } catch (error) {
          if (!(error instanceof TranslationError) || !error.retryable || attemptEmitted || retries >= MAX_RETRIES) throw error;
          await delay(error.retryAfterMs ?? (250 * 2 ** retries + Math.floor(Math.random() * 100)), undefined, { signal });
        }
      }
      emit(piece.text.slice(offset + source.length));
    }
    return allPiecesComplete;
  }

  async #request(request: ProviderRequest, timeoutMs: number, emit: (delta: string) => void, requiresEnabled = true): Promise<boolean> {
    const release = await this.#semaphore.acquire(request.signal);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    const signal = NodeAbortSignal.any([deadline.signal, request.signal]);
    try {
      if (requiresEnabled) this.#ensureEnabled();
      let complete = false;
      for await (const delta of streamProvider({
        ...request, signal, onCompleteStatus: (status) => { complete = status; },
      }, this.#fetch)) {
        if (signal.aborted) throw cancelled();
        emit(delta);
      }
      if (signal.aborted) throw cancelled();
      return complete;
    } catch (error) {
      if (request.signal.aborted) throw cancelled();
      if (deadline.signal.aborted) throw new TranslationError("timeout", "The translation request timed out.", true);
      throw error;
    } finally {
      clearTimeout(timer);
      release();
    }
  }

  async lookupCache(
    texts: readonly string[],
    targetLanguage = this.#settings.targetLanguage,
    contextHints?: readonly (string | null | undefined)[],
  ): Promise<CacheLookupResults> {
    const settings = this.#settings;
    return Promise.all(texts.map(async (text, index) => {
      const detection = detectLanguage(text.trim());
      if (detection === "none") return { hit: true, translatedText: text, skipped: true, skipReason: "empty" };
      if (settings.skipSameLanguage && detection === targetLanguage) {
        return { hit: true, translatedText: text, skipped: true, skipReason: "same_language", detectedLanguage: detection };
      }
      if (!settings.cacheEnabled) return { hit: false };
      const contextHint = providerUsesContextHint(settings.provider, settings.model) ? contextHints?.[index] || undefined : undefined;
      let entry = await this.#cache.get(makeCacheKey({ ...settings, text, targetLanguage, contextHint }));
      if (!entry && contextHint) {
        entry = await this.#cache.get(makeCacheKey({ ...settings, text, targetLanguage }), { recordStats: false });
      }
      return entry ? { hit: true, ...entry } as const : { hit: false } as const;
    }));
  }

  testConnection(overrides: ConnectionOverrides = {}): Promise<TranslationTestConnectionOutput> {
    return this.#track(this.#testConnection(overrides));
  }

  async #testConnection(overrides: ConnectionOverrides): Promise<TranslationTestConnectionOutput> {
    const start = performance.now();
    const settings = this.#settings;
    const provider = overrides.provider ?? settings.provider;
    const changed = provider !== settings.provider;
    const model = overrides.model ?? (changed ? defaultModelForProvider(provider) : settings.model);
    const requestedBaseUrl = overrides.baseUrl?.trim() ?? "";
    const baseUrl = requestedBaseUrl || (changed ? defaultBaseUrlForProvider(provider) : settings.baseUrl);
    const defaultEnv = PROVIDER_PRESETS.find((preset) => preset.provider === provider)?.apiKeyEnvVar ?? "";
    const apiKeyEnvVar = overrides.apiKeyEnvVar ?? (changed ? defaultEnv : settings.apiKeyEnvVar);
    const targetDestination = canonicalCredentialDestination(provider, baseUrl);
    const savedDestination = canonicalCredentialDestination(settings.provider, settings.baseUrl);
    const savedDestinationMatches = this.#settingsReady && targetDestination !== null && targetDestination === savedDestination;
    const allowEnv = savedDestinationMatches && isApprovedSavedEnvVar(settings, provider, baseUrl, apiKeyEnvVar);
    const sampleInput = "I will check the configuration and verify the result.";
    let sampleOutput = "";
    try {
      const explicitKey = overrides.apiKey?.trim() || null;
      let apiKey = provider === "google-free" ? null : explicitKey;
      if (provider !== "google-free" && !apiKey && savedDestinationMatches) {
        try {
          apiKey = this.#credentials.resolveApiKey({ destination: targetDestination, apiKeyEnvVar, allowEnv });
        } catch {
          throw new TranslationError("not_configured", "Unable to read the translation API key.");
        }
      }
      if (
        provider !== "google-free" && !apiKey && targetDestination &&
        !(provider === "openai-compatible" && isLocalEndpointUrl(baseUrl))
      ) {
        throw new TranslationError(
          "not_configured",
          savedDestinationMatches
            ? "Enter an API key for this translation destination."
            : "Enter an API key for this destination or save the provider configuration first.",
        );
      }
      await this.#request({
        provider, baseUrl, model, apiKey, text: sampleInput,
        targetLanguage: overrides.targetLanguage ?? settings.targetLanguage, customPrompt: "", signal: this.#lifetime.signal,
      }, overrides.timeoutMs ?? settings.timeoutMs, (delta) => { sampleOutput += delta; }, false);
      return { ok: true, provider, model, latencyMs: performance.now() - start, sampleInput, sampleOutput };
    } catch (error) {
      const { code, message, statusCode } = failure(error, this.#lifetime.signal);
      return { ok: false, provider, model, latencyMs: performance.now() - start, code, message, statusCode };
    }
  }

  dispose(): Promise<void> {
    if (!this.#disposal) {
      this.#lifetime.abort();
      for (const job of this.#inFlight.values()) job.controller.abort();
      this.#disposal = Promise.allSettled(this.#active).then(() => this.#cache.close());
    }
    return this.#disposal;
  }
}
