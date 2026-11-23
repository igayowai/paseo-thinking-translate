import { randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { CredentialStatus } from "../shared/contracts.ts";
import { canonicalCredentialDestination, ProviderKindSchema, type ProviderKind } from "../shared/settings.ts";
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

export function redactSecrets(text: string, secrets: readonly (string | null | undefined)[] = []): string {
  let result = text
    .replace(
      /(["'](?:authorization|proxy-authorization|x-api-key|x-goog-api-key|api[-_]?key)["']\s*:\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,\s}]+)/gi,
      `$1"${REDACTED}"`,
    )
    .replace(
      /(\b(?:authorization|proxy-authorization|x-api-key|x-goog-api-key|api[-_]?key)\s*[:=]\s*)[^\r\n]*/gi,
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

function parseSecrets(value: unknown): SecretsFileV2 | null {
  const record = asRecord(value);
  const source = record?.destinations;
  const destinationRecord = asRecord(source);
  if (record?.version !== 2 || !destinationRecord) return null;
  const destinations: Record<string, StoredDestinationSecret> = {};
  for (const [destination, entry] of Object.entries(destinationRecord)) {
    if (
      destination && isStoredSecret(entry) && entry.provider !== "google-free" &&
      canonicalCredentialDestination(entry.provider, entry.baseUrl) === destination
    ) {
      destinations[destination] = entry;
    }
  }
  return { version: 2, destinations };
}

export class CredentialStore {
  readonly #directory: string;
  readonly #file: string;

  constructor(dataDir = pluginDataDirectory()) {
    this.#directory = dataDir;
    this.#file = join(dataDir, "secrets.json");
  }

  #secureDirectory(create: boolean): void {
    if (create) mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.#directory).isDirectory()) throw new Error("Invalid credential directory.");
    chmodSync(this.#directory, 0o700);
  }

  #readSecrets(): SecretsFileV2 | null {
    try {
      this.#secureDirectory(false);
      const file = openSync(this.#file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!fstatSync(file).isFile()) throw new Error("Invalid credential file.");
        fchmodSync(file, 0o600);
        return parseSecrets(JSON.parse(readFileSync(file, "utf8")));
      } finally {
        closeSync(file);
      }
    } catch (error) {
      if (hasErrorCode(error, "ENOENT") || error instanceof SyntaxError) return null;
      throw new Error("Unable to read the stored API keys.");
    }
  }

  getStoredKey(destination: string | null): string | null {
    const key = destination?.trim();
    if (!key) return null;
    const stored = this.#readSecrets()?.destinations[key];
    return stored?.apiKey.trim() || null;
  }

  setStoredKey(destination: string, meta: { provider: ProviderKind; baseUrl: string }, value: string): void {
    const key = destination.trim();
    const apiKey = value.trim();
    if (!key || canonicalCredentialDestination(meta.provider, meta.baseUrl) !== key || meta.provider === "google-free") {
      throw new Error("A valid credential destination is required.");
    }
    if (!apiKey || /[\r\n\0]/.test(apiKey)) throw new Error("Invalid API key.");
    const temporary = join(this.#directory, `.secrets-${randomUUID()}.tmp`);
    try {
      this.#secureDirectory(true);
      const current = this.#readSecrets() ?? { version: 2 as const, destinations: {} };
      current.destinations[key] = {
        apiKey,
        provider: meta.provider,
        baseUrl: meta.baseUrl,
        updatedAt: new Date().toISOString(),
      };
      writeFileSync(temporary, JSON.stringify(current), { mode: 0o600, flag: "wx" });
      renameSync(temporary, this.#file);
    } catch {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // The temporary file was created with private permissions.
      }
      throw new Error("Unable to save the API key.");
    }
  }

  clearStoredKey(destination: string | null): void {
    const key = destination?.trim();
    if (!key) return;
    try {
      const current = this.#readSecrets();
      if (!current || !(key in current.destinations)) return;
      delete current.destinations[key];
      if (Object.keys(current.destinations).length === 0) {
        rmSync(this.#file, { force: true });
        return;
      }
      const temporary = join(this.#directory, `.secrets-${randomUUID()}.tmp`);
      try {
        writeFileSync(temporary, JSON.stringify(current), { mode: 0o600, flag: "wx" });
        renameSync(temporary, this.#file);
      } catch {
        rmSync(temporary, { force: true });
        throw new Error("Unable to remove the stored API key.");
      }
    } catch (error) {
      if (error instanceof Error && error.message === "Unable to remove the stored API key.") throw error;
      if (!hasErrorCode(error, "ENOENT")) throw new Error("Unable to remove the stored API key.");
    }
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
    };
  }
}
