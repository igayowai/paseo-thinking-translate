import { homedir } from "node:os";
import { join } from "node:path";

export function pluginDataDirectory(): string {
  return join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "plugin-data", "paseo-thinking-translate");
}

export function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
