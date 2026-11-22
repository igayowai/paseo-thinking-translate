import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { compatFoldKeysRpc, VividCompatStatus } from "../shared/contracts.ts";
import { reasoningFoldKey } from "../shared/text.ts";
import { hasErrorCode } from "./storage.ts";

const VIVID_ID = "vivid-activity";
const PAGE_SIZE = 250;
const UNKNOWN_PREFERENCES = {
  vividFoldEnabled: false,
  vividTakeoverScope: null,
  vividThinkingExpansion: null,
} as const;

const displaySettings = z.object({
  takeover: z.enum(["all", "reasoning", "off"]).default("all"),
  fold: z.boolean().default(true),
  expansion: z.object({
    thinking: z.enum(["latest", "never", "always", "failures"]).default("latest"),
  }).default({ thinking: "latest" }),
});
const displayEnvelope = z.object({ version: z.literal(1), values: displaySettings.nullable() });
const enabledPlugin = z.object({ enabled: z.boolean().optional(), disabled: z.boolean().optional() });

export function paseoHomeDirectory(): string {
  return process.env.PASEO_HOME || join(homedir(), ".paseo");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function isVividConfiguredEnabled(paseoHome: string): boolean {
  try {
    const config = asRecord(JSON.parse(readFileSync(join(paseoHome, "config.json"), "utf8")));
    if (config.pluginsEnabled !== true) return false;
    const plugins = config.plugins;
    const entry = Array.isArray(plugins)
      ? plugins.find((candidate: unknown) => {
          const record = asRecord(candidate);
          return record.id === VIVID_ID || record.pluginId === VIVID_ID;
        })
      : asRecord(plugins)[VIVID_ID];
    const parsed = enabledPlugin.safeParse(entry);
    return parsed.success && parsed.data.enabled !== false && parsed.data.disabled !== true;
  } catch {
    return false;
  }
}

/** Reads the configured installation and the host-scoped display settings. */
export function readVividCompatStatus(paseoHome = paseoHomeDirectory()): VividCompatStatus {
  if (!isVividConfiguredEnabled(paseoHome)) {
    return { vividInstalled: false, ...UNKNOWN_PREFERENCES };
  }

  let values: z.output<typeof displaySettings>;
  try {
    const settings = readFileSync(join(paseoHome, "plugin-settings", VIVID_ID, "display.json"), "utf8");
    values = displayEnvelope.parse(JSON.parse(settings)).values ?? displaySettings.parse({});
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) return { vividInstalled: true, ...UNKNOWN_PREFERENCES };
    values = displaySettings.parse({});
  }
  const thinking = values.expansion.thinking;
  return {
    vividInstalled: true,
    vividFoldEnabled: values.takeover !== "off" && values.fold,
    vividTakeoverScope: values.takeover,
    // Reasoning is a settled, non-failed row in the fold index.
    vividThinkingExpansion: thinking === "failures" ? "never" : thinking,
  };
}

type Scope = "all" | "reasoning";

interface TimelineStep {
  readonly kind: "reasoning" | "tool";
  readonly key: string;
  readonly turnId?: string;
  readonly running?: boolean;
  readonly failed?: boolean;
  readonly notice?: boolean;
}

type TimelineRow = TimelineStep | { readonly kind: "boundary" };

interface ActivitySegment {
  readonly steps: TimelineStep[];
  readonly turnId?: string;
  followed: boolean;
}

const CLAUDE_HIDDEN_TASKS = new Set(["taskcreate", "taskupdate", "tasklist"]);
const TODO_STATUSES = new Set(["pending", "in_progress", "completed"]);

function taskDisposition(provider: string, name: string, detail: Record<string, unknown>): "boundary" | "skip" | undefined {
  const normalized = name.trim().replace(/[.\s-]+/g, "_").toLowerCase();
  const input = detail.type === "unknown" ? asRecord(detail.input) : {};
  if (normalized === "todowrite" || normalized === "todo_write") {
    const todos = input.todos;
    const nativeTask = Array.isArray(todos) && todos.every((todo: unknown) => {
      const item = asRecord(todo);
      return typeof item.content === "string" && TODO_STATUSES.has(String(item.status));
    });
    if (nativeTask) return "boundary";
    if (provider === "claude") return "skip";
  }
  if (provider === "claude" && CLAUDE_HIDDEN_TASKS.has(normalized)) return "skip";
  if (normalized === "update_plan" && Array.isArray(input.plan) &&
    input.plan.every((step: unknown) => typeof asRecord(step).step === "string")) return "boundary";
  return undefined;
}

function composioResults(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 4) return undefined;
  if (typeof value === "string") {
    try {
      return composioResults(JSON.parse(value), depth + 1);
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const results = composioResults(entry, depth + 1);
      if (results) return results;
    }
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const record = asRecord(value);
  const results = asRecord(record.data).results;
  if (results && typeof results === "object" && !Array.isArray(results)) return asRecord(results);
  return composioResults(record.output, depth + 1) ?? composioResults(record.text, depth + 1) ??
    composioResults(record.content, depth + 1);
}

function isOtherPluginCard(name: string, status: unknown, output: unknown): boolean {
  if (status !== "completed") return false;
  if (/^(?:mcp__)?bots(?:__|\.|_)(?:propose_skill|propose_routine|propose_changes)$/.test(name.trim())) {
    try {
      const text = typeof output === "string" ? output : JSON.stringify(output ?? null);
      return /\bproposal p-[a-z0-9]{10}\b/i.test(text);
    } catch {
      return false;
    }
  }
  if (!/^(?:mcp__)?composio(?:__|\.|_)COMPOSIO_MANAGE_CONNECTIONS$/.test(name.trim())) return false;
  return Object.values(composioResults(output) ?? {}).some((result) => {
    const redirect = asRecord(result).redirect_url;
    if (typeof redirect !== "string") return false;
    try {
      const url = new URL(redirect);
      return url.protocol === "https:" && (url.hostname === "composio.dev" || url.hostname.endsWith(".composio.dev"));
    } catch {
      return false;
    }
  });
}

function classifyTimelineEntry(entry: unknown, scope: Scope): TimelineRow | undefined {
  const source = asRecord(entry);
  const item = asRecord(source.item);
  if (typeof item.type !== "string") return undefined;
  if (item.type === "plugin" && item.kind === "vivid-turn-time") return undefined;
  const turnId = typeof source.turnId === "string" && source.turnId ? source.turnId : undefined;
  if (item.type === "reasoning" && typeof item.text === "string") {
    return { kind: "reasoning", key: reasoningFoldKey(item.text), turnId };
  }
  if (item.type !== "tool_call" || typeof item.name !== "string" || typeof item.callId !== "string") {
    return { kind: "boundary" };
  }

  const detail = asRecord(item.detail);
  const provider = typeof source.provider === "string" ? source.provider : "";
  const task = taskDisposition(provider, item.name, detail);
  if (task === "skip") return undefined;
  if (task === "boundary" || scope === "reasoning" || detail.type === "plan" ||
    (item.name === "speak" && detail.type === "unknown" && typeof detail.input === "string" && detail.input.trim()) ||
    (item.name === "agent_message" && item.callId.startsWith("paseo-agent-message:")) ||
    (item.name === "heartbeat" && item.callId.startsWith("paseo-system:")) ||
    isOtherPluginCard(item.name, item.status, detail.output)) return { kind: "boundary" };

  const metadata = asRecord(item.metadata);
  const notice = item.name === "task_notification" &&
    (metadata.source === undefined || metadata.source === "claude_task_notification");
  const status = notice && typeof metadata.status === "string" ? metadata.status.trim().toLowerCase() : item.status;
  return {
    kind: "tool", key: `t:${item.callId}`, turnId, notice,
    running: !notice && status === "running",
    failed: status === "failed" || (notice && status === "error"),
  };
}

/** Projects the default folded reasoning from the fetched timeline window. */
export function computeFoldedReasoningKeys(
  entries: readonly unknown[],
  { agentRunning, scope, keep = 2, minFold = 2, minHidden = 2 }: {
    readonly agentRunning: boolean;
    readonly scope: Scope;
    readonly keep?: number;
    readonly minFold?: number;
    readonly minHidden?: number;
  },
): string[] {
  const occurrences = new Map<string, number>();
  const segments: ActivitySegment[] = [];
  let current: ActivitySegment | undefined;
  for (const entry of entries) {
    const row = classifyTimelineEntry(entry, scope);
    if (!row) continue;
    if (current && (row.kind === "boundary" ||
      (row.turnId !== undefined && current.turnId !== undefined && row.turnId !== current.turnId))) {
      current.followed = true;
      current = undefined;
    }
    if (row.kind === "boundary") continue;
    if (!current) {
      current = { steps: [], turnId: row.turnId, followed: false };
      segments.push(current);
    }
    current.steps.push(row);
    occurrences.set(row.key, (occurrences.get(row.key) ?? 0) + 1);
  }

  const unique = (step: TimelineStep) => occurrences.get(step.key) === 1;
  const folded: string[] = [];
  for (const { steps, followed } of segments) {
    const running = (!followed && agentRunning) || steps.some((step) => step.running);
    let candidates: TimelineStep[];
    if (running) {
      const settled = steps.filter((step) => !step.running);
      const earlier = settled.slice(0, Math.max(0, settled.length - keep));
      candidates = earlier.filter((step) => unique(step) && !step.failed);
    } else {
      candidates = steps.filter(unique);
      // Vivid opens a completed, failed segment by default.
      if (candidates.some((step) => step.failed)) continue;
    }
    if (candidates.filter((step) => !step.notice).length < (running ? minHidden : minFold)) continue;
    for (const step of candidates) {
      if (step.kind === "reasoning") folded.push(step.key);
    }
  }
  return folded;
}

type FoldKeysResult = RpcOutput<typeof compatFoldKeysRpc>;
const UNAVAILABLE = { foldedKeys: [], agentRunning: null } satisfies FoldKeysResult;

export async function handleCompatFoldKeys(
  agentId: string,
  context: PluginHandlerContext,
  status: VividCompatStatus,
): Promise<FoldKeysResult> {
  const scope = status.vividTakeoverScope;
  if (!status.vividInstalled || !status.vividFoldEnabled || !scope || scope === "off" || agentId.startsWith("provider:")) {
    return UNAVAILABLE;
  }

  try {
    const timeline = context.paseo.agents.ref(agentId).timeline;
    const tail = await timeline.refetch({ direction: "tail", limit: PAGE_SIZE, projection: "projected" });
    if (tail.error || !Array.isArray(tail.entries)) return UNAVAILABLE;
    const cursor = tail.startCursor;
    let olderEntries: typeof tail.entries = [];
    if (tail.hasOlder && cursor && cursor.epoch === tail.epoch) {
      try {
        const older = await timeline.refetch({ direction: "before", cursor, limit: PAGE_SIZE, projection: "projected" });
        if (!older.error && !older.reset && !older.staleCursor && !older.gap &&
          older.epoch === tail.epoch && Array.isArray(older.entries)) {
          olderEntries = older.entries;
        }
      } catch {
        // A failed history fetch leaves the tail usable.
      }
    }
    const rows = new Map([...olderEntries, ...tail.entries].map((entry) => [entry.seqStart, entry]));
    const entries = [...rows.values()].sort((first, second) => first.seqStart - second.seqStart);
    const agentRunning = typeof tail.agent?.status === "string" ? tail.agent.status === "running" : null;
    return { agentRunning, foldedKeys: computeFoldedReasoningKeys(entries, { agentRunning: agentRunning ?? true, scope }) };
  } catch {
    return UNAVAILABLE;
  }
}
