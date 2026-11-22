import { randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { CredentialStatus } from "../shared/contracts.ts";
import { hasErrorCode, pluginDataDirectory } from "./storage.ts";

const REDACTED = "[REDACTED]";

export function redactSecrets(text: string, secrets: readonly (string | null | undefined)[] = []): string {
  // Handle serialized headers, raw HTTP header lines, and query parameters.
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
      // A malformed Unicode string can still be redacted in its literal and JSON forms.
    }
  }
  for (const form of [...forms].sort((a, b) => b.length - a.length)) {
    result = result.replaceAll(form, () => REDACTED);
  }
  return result;
}

function maskKey(key: string): string {
  if (key.length < 10) return "••••";
  return `${key.startsWith("sk-") ? "sk-" : ""}••••${key.slice(-4)}`;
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

  getStoredKey(): string | null {
    try {
      this.#secureDirectory(false);
      const file = openSync(this.#file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!fstatSync(file).isFile()) throw new Error("Invalid credential file.");
        fchmodSync(file, 0o600);
        const data: { apiKey?: unknown } | null = JSON.parse(readFileSync(file, "utf8"));
        return typeof data?.apiKey === "string" ? data.apiKey.trim() || null : null;
      } finally {
        closeSync(file);
      }
    } catch (error) {
      if (hasErrorCode(error, "ENOENT") || error instanceof SyntaxError) return null;
      throw new Error("Unable to read the stored API key.");
    }
  }

  setStoredKey(value: string): void {
    const apiKey = value.trim();
    if (!apiKey || /[\r\n\0]/.test(apiKey)) throw new Error("Invalid API key.");
    const temporary = join(this.#directory, `.secrets-${randomUUID()}.tmp`);
    try {
      this.#secureDirectory(true);
      writeFileSync(temporary, JSON.stringify({ apiKey }), { mode: 0o600, flag: "wx" });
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

  clearStoredKey(): void {
    try {
      this.#secureDirectory(false);
      rmSync(this.#file, { force: true });
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) throw new Error("Unable to remove the stored API key.");
    }
  }

  resolveApiKey(apiKeyEnvVar: string): string | null {
    const name = apiKeyEnvVar.trim();
    return this.getStoredKey() ?? (name ? process.env[name]?.trim() || null : null);
  }

  getCredentialStatus(apiKeyEnvVar: string): CredentialStatus {
    const stored = this.getStoredKey();
    const envVarName = apiKeyEnvVar.trim() || null;
    const fromEnv = envVarName ? process.env[envVarName]?.trim() || null : null;
    const effective = stored ?? fromEnv;
    return {
      hasStoredKey: stored !== null,
      maskedHint: effective ? maskKey(effective) : null,
      envVarName,
      envVarPresent: fromEnv !== null,
      effectiveSource: stored ? "stored" : fromEnv ? "env" : "none",
    };
  }
}
