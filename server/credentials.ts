import { randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { CredentialStatus } from "../shared/contracts.ts";
import { canonicalCredentialDestination, isLocalEndpointUrl, ProviderKindSchema, type ProviderKind } from "../shared/settings.ts";
import { hasErrorCode, pluginDataDirectory } from "./storage.ts";

const REDACTED = "[REDACTED]";

export interface StoredDestinationSecret {
  apiKey: string;
  provider: ProviderKind;
  baseUrl: string;
  updatedAt: string;
}

export interface SecretsFileV2 {
  version: 2;
  destinations: Record<string, StoredDestinationSecret>;
}

type ReadSecretsResult =
  | { status: "ok"; data: { version: 2; destinations: Record<string, unknown> } }
  | { status: "missing" }
  | { status: "corrupt" }
  | { status: "unsupported_version" };

const INVALID_SECRETS_FILE = "Stored credentials file is corrupted or uses an unsupported format.";

export function redactSecrets(text: string, secrets: readonly (string | null | undefined)[] = []): string {
  let result = text
    .replace(
      /(["'](?:authorization|proxy-authorization|x-api-key|x-goog-api-key|ocp-apim-subscription-key|api[-_]?key)["']\s*:\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,\s}]+)/gi,
      `$1"${REDACTED}"`,
    )
    .replace(
      /(\b(?:authorization|proxy-authorization|x-api-key|x-goog-api-key|ocp-apim-subscription-key|api[-_]?key)\s*[:=]\s*)[^\r\n]*/gi,
      `$1${REDACTED}`,
    )
    .replace(/([?&](?:key|token|access_token|api[-_]?key)=)[^&#\s]+/gi, `$1${REDACTED}`)
    .replace(/\b(Bearer|Basic)\s+[^\s,;"']+/gi, `$1 ${REDACTED}`);

  const forms = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    forms.add(secret);
    forms.add(JSON.stringify(secret).slice(1, -1));
    forms.add(new URLSearchParams({ key: secret }).toString().slice(4));
    try {
      forms.add(encodeURIComponent(secret));
    } catch {
      // The literal and JSON forms still cover malformed Unicode input.
    }
  }
  for (const form of [...forms].sort((left, right) => right.length - left.length)) {
    result = result.replaceAll(form, () => REDACTED);
  }
  return result;
}

function maskKey(key: string): string {
  if (key.length < 10) return "••••";
  return `${key.startsWith("sk-") ? "sk-" : ""}••••${key.slice(-4)}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function isStoredSecret(value: unknown): value is StoredDestinationSecret {
  const record = asRecord(value);
  return Boolean(
    record && typeof record.apiKey === "string" && record.apiKey.trim() &&
    ProviderKindSchema.safeParse(record.provider).success && typeof record.baseUrl === "string" &&
    typeof record.updatedAt === "string",
  );
}

function parseSecrets(value: unknown): ReadSecretsResult {
  const record = asRecord(value);
  if (record && typeof record.version === "number" && record.version !== 2) return { status: "unsupported_version" };
  const destinations = asRecord(record?.destinations);
  if (record?.version !== 2 || !destinations) return { status: "corrupt" };
  return { status: "ok", data: { version: 2, destinations } };
}

export class CredentialStore {
  readonly #directory: string;
  readonly #file: string;
  #revision = 0;
  #snapshot: { ino: number; mtimeMs: number; size: number; result: ReadSecretsResult } | undefined;

  constructor(dataDir = pluginDataDirectory()) {
    this.#directory = dataDir;
    this.#file = join(dataDir, "secrets.json");
  }

  #secureDirectory(create: boolean): void {
    if (create) mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(this.#directory);
    if (!stat.isDirectory()) throw new Error("Invalid credential directory.");
    if ((stat.mode & 0o777) !== 0o700) chmodSync(this.#directory, 0o700);
  }

  #readSecrets(): ReadSecretsResult {
    try {
      this.#secureDirectory(false);
      const file = openSync(this.#file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(file);
        if (!stat.isFile()) throw new Error("Invalid credential file.");
        if ((stat.mode & 0o777) !== 0o600) fchmodSync(file, 0o600);
        const { ino, mtimeMs, size } = stat;
        const cached = this.#snapshot;
        if (cached?.ino === ino && cached.mtimeMs === mtimeMs && cached.size === size) return cached.result;
        let result: ReadSecretsResult;
        try {
          result = parseSecrets(JSON.parse(readFileSync(file, "utf8")));
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          result = { status: "corrupt" };
        }
        this.#snapshot = { ino, mtimeMs, size, result };
        return result;
      } finally {
        closeSync(file);
      }
    } catch (error) {
      this.#snapshot = undefined;
      if (hasErrorCode(error, "ENOENT")) return { status: "missing" };
      throw new Error("Unable to read the stored API keys.");
    }
  }

  getStoredKey(destination: string | null): string | null {
    const key = destination?.trim();
    if (!key) return null;
    const current = this.#readSecrets();
    if (current.status !== "ok") return null;
    const stored = current.data.destinations[key];
    return isStoredSecret(stored) && stored.provider !== "google-free" &&
      canonicalCredentialDestination(stored.provider, stored.baseUrl) === key
      ? stored.apiKey.trim()
      : null;
  }

  getRevision(): number {
    return this.#revision;
  }

  #writeDestinations(destinations: Record<string, unknown>, errorMessage: string): void {
    const temporary = join(this.#directory, `.secrets-${randomUUID()}.tmp`);
    try {
      if (Object.keys(destinations).length === 0) {
        rmSync(this.#file, { force: true });
      } else {
        this.#secureDirectory(true);
        writeFileSync(temporary, JSON.stringify({ version: 2, destinations }), { mode: 0o600, flag: "wx" });
        renameSync(temporary, this.#file);
      }
      this.#snapshot = undefined;
      this.#revision += 1;
    } catch {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // The temporary file was created with private permissions.
      }
      throw new Error(errorMessage);
    }
  }

  setStoredKey(destination: string, meta: { provider: ProviderKind; baseUrl: string }, value: string): void {
    const key = destination.trim();
    const apiKey = value.trim();
    if (!key || canonicalCredentialDestination(meta.provider, meta.baseUrl) !== key || meta.provider === "google-free") {
      throw new Error("A valid credential destination is required.");
    }
    if (!apiKey || /[\r\n\0]/.test(apiKey)) throw new Error("Invalid API key.");
    const current = this.#readSecrets();
    if (current.status === "corrupt" || current.status === "unsupported_version") throw new Error(INVALID_SECRETS_FILE);
    const destinations = {
      ...(current.status === "ok" ? current.data.destinations : undefined),
      [key]: {
        apiKey,
        provider: meta.provider,
        baseUrl: meta.baseUrl,
        updatedAt: new Date().toISOString(),
      },
    };
    this.#writeDestinations(destinations, "Unable to save the API key.");
  }

  clearStoredKey(destination: string | null): void {
    const key = destination?.trim();
    if (!key) return;
    const current = this.#readSecrets();
    if (current.status === "corrupt" || current.status === "unsupported_version") throw new Error(INVALID_SECRETS_FILE);
    if (current.status === "missing" || !Object.hasOwn(current.data.destinations, key)) return;
    const destinations = { ...current.data.destinations };
    delete destinations[key];
    this.#writeDestinations(destinations, "Unable to remove the stored API key.");
  }

  resolveApiKey(input: { destination: string | null; apiKeyEnvVar: string; allowEnv: boolean }): string | null {
    const stored = this.getStoredKey(input.destination);
    if (stored) return stored;
    const envVar = input.apiKeyEnvVar.trim();
    return input.allowEnv && envVar ? process.env[envVar]?.trim() || null : null;
  }

  getCredentialStatus(input: {
    destination: string | null;
    apiKeyEnvVar: string;
    allowEnv: boolean;
    allowEnvProbe?: boolean;
    provider?: ProviderKind;
    baseUrl?: string;
  }): CredentialStatus {
    const destination = input.destination?.trim() || null;
    const envVarName = input.apiKeyEnvVar.trim() || null;
    const stored = this.getStoredKey(destination);
    const probeEnv = input.allowEnv || input.allowEnvProbe === true;
    const fromEnv = probeEnv && envVarName ? process.env[envVarName]?.trim() || null : null;
    const effective = stored ?? (input.allowEnv ? fromEnv : null);
    return {
      destination,
      hasStoredKey: stored !== null,
      maskedHint: effective ? maskKey(effective) : null,
      envVarName,
      envVarPresent: fromEnv !== null,
      envVarApproved: input.allowEnv && Boolean(envVarName),
      effectiveSource: stored ? "stored" : input.allowEnv && fromEnv ? "env" : "none",
      keyRequired: input.provider !== "google-free" &&
        !(input.provider === "openai-compatible" && isLocalEndpointUrl(input.baseUrl ?? "")),
    };
  }
}
