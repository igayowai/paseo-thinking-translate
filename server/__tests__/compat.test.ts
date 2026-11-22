import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { VividCompatStatus } from "../../shared/contracts.ts";
import { reasoningFoldKey } from "../../shared/text.ts";
import { computeFoldedReasoningKeys, handleCompatFoldKeys, readVividCompatStatus } from "../compat.ts";

const installed: VividCompatStatus = {
  vividInstalled: true, vividFoldEnabled: true, vividTakeoverScope: "all", vividThinkingExpansion: "latest",
};
const unavailable: VividCompatStatus = {
  vividInstalled: false, vividFoldEnabled: false, vividTakeoverScope: null, vividThinkingExpansion: null,
};

async function configFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "thinking-translate-compat-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const displayDirectory = join(root, "plugin-settings", "vivid-activity");
  await mkdir(displayDirectory, { recursive: true });
  return {
    root,
    config: (value: unknown) => writeFile(join(root, "config.json"), JSON.stringify(value)),
    display: (value: unknown) => writeFile(join(displayDirectory, "display.json"), JSON.stringify(value)),
    displayPath: join(displayDirectory, "display.json"),
  };
}

const source = { source: "directory", path: "/fixture/vivid-activity" };

test("reads Paseo's keyed plugin configuration and the v1 display envelope", async (t) => {
  const fixture = await configFixture(t);
  await fixture.config({ pluginsEnabled: true, plugins: { "vivid-activity": { ...source, enabled: true } } });
  assert.deepEqual(readVividCompatStatus(fixture.root), installed);
  await fixture.display({ version: 1, values: { takeover: "reasoning", fold: false, expansion: { thinking: "always", shell: "never" } } });
  assert.deepEqual(readVividCompatStatus(fixture.root), {
    vividInstalled: true, vividFoldEnabled: false, vividTakeoverScope: "reasoning", vividThinkingExpansion: "always",
  });
  await fixture.display({ version: 1, values: { takeover: "off", fold: true, expansion: { thinking: "failures" } } });
  assert.deepEqual(readVividCompatStatus(fixture.root), {
    vividInstalled: true, vividFoldEnabled: false, vividTakeoverScope: "off", vividThinkingExpansion: "never",
  });
});

test("supports array installs and ignores stale files when Vivid is absent or disabled", async (t) => {
  const fixture = await configFixture(t);
  await mkdir(join(fixture.root, "plugins", "vivid-activity"), { recursive: true });
  await fixture.display({ version: 1, values: {} });
  assert.deepEqual(readVividCompatStatus(fixture.root), unavailable);
  for (const config of [
    { pluginsEnabled: false, plugins: { "vivid-activity": source } },
    { plugins: { "vivid-activity": source } },
    { pluginsEnabled: true, plugins: {} },
    { pluginsEnabled: true, plugins: { "vivid-activity": { ...source, enabled: false } } },
    { pluginsEnabled: true, plugins: [{ id: "vivid-activity", ...source, enabled: false }] },
  ]) {
    await fixture.config(config);
    assert.deepEqual(readVividCompatStatus(fixture.root), unavailable);
  }
  await fixture.config({ pluginsEnabled: true, plugins: [{ id: "other-plugin" }, { id: "vivid-activity", ...source }] });
  assert.deepEqual(readVividCompatStatus(fixture.root), installed);
});

test("returns no active folding when stored display settings are invalid or from a newer version", async (t) => {
  const fixture = await configFixture(t);
  await fixture.config({ pluginsEnabled: true, plugins: { "vivid-activity": source } });
  const invalidDisplay = { ...unavailable, vividInstalled: true };
  for (const display of [
    { version: 2, values: {} }, { version: 1, values: { fold: "true" } },
    { version: 1, values: { takeover: "unknown" } }, { version: 1, values: [] },
    { version: 1, values: { expansion: { thinking: "unknown" } } },
  ]) {
    await fixture.display(display);
    assert.deepEqual(readVividCompatStatus(fixture.root), invalidDisplay);
  }
  await writeFile(fixture.displayPath, "{broken json");
  assert.deepEqual(readVividCompatStatus(fixture.root), invalidDisplay);
  await writeFile(join(fixture.root, "config.json"), "{broken json");
  assert.deepEqual(readVividCompatStatus(fixture.root), unavailable);
});

const keys = (...texts: string[]) => texts.map(reasoningFoldKey);
const thought = (text: string, turnId?: string) => ({ turnId, item: { type: "reasoning", text } });
const tool = (callId: string, {
  name = "read", status = "completed", turnId, provider, detail = { type: "unknown" }, metadata,
}: { name?: string; status?: string; turnId?: string; provider?: string; detail?: unknown; metadata?: unknown } = {}) => ({
  turnId, provider, item: { type: "tool_call", name, callId, status, detail, metadata },
});
const marker = { item: { type: "plugin", kind: "vivid-turn-time" } };
const reply = { item: { type: "assistant_message", text: "Done" } };
const idle = { scope: "all", agentRunning: false } as const;
const running = { scope: "all", agentRunning: true } as const;

test("turn IDs and visible content seal consecutive steps while singleton segments remain open", () => {
  const rows = [
    thought("first", "turn-1"), marker, tool("read", { turnId: "turn-1" }),
    thought("alone", "turn-2"),
    thought("third", "turn-3"), thought("fourth", "turn-3"), reply,
    thought("tail", "turn-4"),
  ];
  assert.deepEqual(computeFoldedReasoningKeys(rows, running), keys("first", "third", "fourth"));
  assert.deepEqual(computeFoldedReasoningKeys(rows, idle), keys("first", "third", "fourth"));
});

test("running segments preserve active calls and the last two settled steps, with a minimum of two earlier steps", () => {
  const earlier = [thought("earliest"), tool("active", { status: "running" }), thought("next")];
  assert.deepEqual(computeFoldedReasoningKeys([...earlier, thought("newest")], running), []);
  const rows = [...earlier, tool("settled"), thought("newest")];
  assert.deepEqual(computeFoldedReasoningKeys(rows, running), keys("earliest", "next"));
  assert.deepEqual(computeFoldedReasoningKeys([...rows, reply], idle), keys("earliest", "next"));
  assert.deepEqual(computeFoldedReasoningKeys([thought("first"), thought("second"), thought("third")], running), []);
});

test("ambiguous reasoning and duplicate tool IDs stay out of the fold threshold across the window", () => {
  const rows = [
    thought("same", "turn-1"), thought("alone", "turn-1"), reply,
    thought("same", "turn-2"), thought("one", "turn-2"), thought("two", "turn-2"), reply,
    thought("third turn"), tool("duplicate"), tool("duplicate"),
  ];
  assert.deepEqual(computeFoldedReasoningKeys(rows, idle), keys("one", "two"));
  assert.deepEqual(computeFoldedReasoningKeys([
    thought("ambiguous"), thought("ambiguous"), thought("only unique earlier"), thought("latest A"), thought("latest B"),
  ], running), []);
});

test("scope, plans, native task rows and spoken messages set boundaries consistently", () => {
  const rows = [thought("start"), tool("read"), thought("end")];
  assert.deepEqual(computeFoldedReasoningKeys(rows, idle), keys("start", "end"));
  assert.deepEqual(computeFoldedReasoningKeys(rows, { ...idle, scope: "reasoning" }), []);

  const todoInput = { type: "unknown", input: { todos: [{ content: "Review", status: "pending" }] } };
  const boundaries = [
    tool("plan", { detail: { type: "plan" } }),
    tool("speak", { name: "speak", detail: { type: "unknown", input: "Read aloud" } }),
    tool("todo", { name: "TodoWrite", provider: "claude", detail: todoInput }),
    tool("other-todo", { name: "todo.write", provider: "opencode", detail: todoInput }),
    tool("update-plan", { name: "update_plan", detail: { type: "unknown", input: { plan: [{ step: "Review" }] } } }),
    tool("paseo-agent-message:1", { name: "agent_message" }),
    tool("paseo-system:1", { name: "heartbeat" }),
    tool("proposal", { name: "mcp__bots__propose_skill", detail: { output: "Created proposal p-1234567890" } }),
    tool("sign-in", { name: "composio.COMPOSIO_MANAGE_CONNECTIONS", detail: {
      output: JSON.stringify({ data: { results: { app: { redirect_url: "https://auth.composio.dev/fixture" } } } }),
    } }),
  ];
  for (const boundary of boundaries) {
    assert.deepEqual(computeFoldedReasoningKeys([thought("left"), boundary, thought("right")], idle), [], boundary.item.name);
  }
  assert.deepEqual(computeFoldedReasoningKeys([thought("ordinary"), tool("speak", { name: "speak" })], idle), keys("ordinary"));
});

test("only Claude hides its task manipulation calls and malformed TodoWrite", () => {
  const hiddenTools = ["TaskCreate", "TaskUpdate", "TaskList", "TodoWrite"].map((name) => tool(name, { name, provider: "claude" }));
  assert.deepEqual(computeFoldedReasoningKeys([thought("single"), ...hiddenTools], idle), []);
  assert.deepEqual(computeFoldedReasoningKeys([thought("one"), ...hiddenTools, thought("two")], {
    ...idle, scope: "reasoning",
  }), keys("one", "two"));
  const otherProvider = tool("visible", { name: "TaskCreate", provider: "custom-claude" });
  assert.deepEqual(computeFoldedReasoningKeys([thought("single"), otherProvider], idle), keys("single"));
});

test("failed steps remain open by default and Claude task notices do not count as steps", () => {
  const failed = tool("failed", { status: "failed" });
  const notice = tool("notification", { name: "task_notification", metadata: { source: "claude_task_notification" } });
  assert.deepEqual(computeFoldedReasoningKeys([thought("single"), notice], idle), []);
  assert.deepEqual(computeFoldedReasoningKeys([thought("first"), failed, thought("second")], idle), []);
  assert.deepEqual(computeFoldedReasoningKeys([
    thought("first"), failed, thought("second"), thought("recent A"), thought("recent B"),
  ], running), keys("first", "second"));
});

type TimelineRefetch = ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>["timeline"]["refetch"];
type FetchOptions = Parameters<TimelineRefetch>[0];
const epoch = "epoch-1";
const olderCursor = { epoch, seq: 4 };
const tailCall = { direction: "tail", limit: 250, projection: "projected" };
const olderCall = { direction: "before", cursor: olderCursor, limit: 250, projection: "projected" };
const row = (seqStart: number, value: ReturnType<typeof thought> | typeof reply) => ({ seqStart, ...value });

function mockTimeline(fetcher: (options: FetchOptions) => unknown) {
  const calls: FetchOptions[] = [];
  const context = {
    paseo: {
      agents: {
        ref() {
          return {
            timeline: {
              async refetch(options: FetchOptions) {
                calls.push(options);
                return fetcher(options);
              },
            },
          };
        },
      },
    },
  } as unknown as PluginHandlerContext;
  return { context, calls };
}

test("loads only one additional projected page, sorts by seqStart and prefers the tail on overlap", async () => {
  const { context, calls } = mockTimeline((options) => options?.direction === "tail" ? {
    epoch, agent: { status: "running" }, hasOlder: true, startCursor: olderCursor,
    entries: [row(8, thought("active second", "turn-2")), row(4, thought("across seam", "turn-1")), row(7, thought("active first", "turn-2")), row(6, reply)],
  } : {
    epoch, hasOlder: true, startCursor: { epoch, seq: 1 }, agent: { status: "idle" },
    entries: [row(4, thought("obsolete overlap", "turn-1")), row(3, thought("earlier page", "turn-1")), row(1, reply)],
  });
  assert.deepEqual(await handleCompatFoldKeys("agent", context, installed), {
    foldedKeys: keys("earlier page", "across seam"), agentRunning: true,
  });
  assert.deepEqual(calls, [tailCall, olderCall]);
});

test("catches duplicate reasoning on opposite pages without treating their rows as overlap", async () => {
  const { context } = mockTimeline((options) => options?.direction === "tail" ? {
    epoch, agent: { status: "idle" }, hasOlder: true, startCursor: olderCursor,
    entries: [row(4, thought("same")), row(5, thought("tail-only"))],
  } : {
    epoch, entries: [row(1, thought("same")), row(2, thought("older-only")), row(3, reply)],
  });
  assert.deepEqual(await handleCompatFoldKeys("agent", context, installed), { foldedKeys: [], agentRunning: false });
});

test("uses the tail if the older page fails, has reset or gap flags, or belongs to another epoch", async () => {
  for (const older of [
    () => { throw new Error("Read failed"); },
    () => ({ epoch, error: "Read failed" }),
    () => ({ epoch }),
    ...[{ epoch: "other" }, { reset: true }, { staleCursor: true }, { gap: true }].map((failure) => () => ({
      epoch, entries: [row(1, thought("left out")), row(2, thought("also left out"))], ...failure,
    })),
  ]) {
    const { context, calls } = mockTimeline((options) => options?.direction === "before" ? older() : {
      epoch, agent: { status: "idle" }, hasOlder: true, startCursor: olderCursor,
      entries: [row(4, thought("tail first")), row(5, thought("tail second"))],
    });
    assert.deepEqual(await handleCompatFoldKeys("agent", context, installed), {
      foldedKeys: keys("tail first", "tail second"), agentRunning: false,
    });
    assert.deepEqual(calls, [tailCall, olderCall]);
  }
});

test("skips pagination without a usable cursor and keeps unknown running state conservative", async () => {
  for (const startCursor of [null, { epoch: "stale", seq: 4 }]) {
    const { context, calls } = mockTimeline(() => ({
      epoch, agent: null, hasOlder: true, startCursor,
      entries: [row(4, thought("first")), row(5, thought("latest"))],
    }));
    assert.deepEqual(await handleCompatFoldKeys("agent", context, installed), { foldedKeys: [], agentRunning: null });
    assert.deepEqual(calls, [tailCall]);
  }
});

test("disabled compatibility and provider subagents avoid reads, and an errored tail is unavailable", async () => {
  const { context, calls } = mockTimeline(() => ({ error: "Agent not found" }));
  const empty = { foldedKeys: [], agentRunning: null };
  assert.deepEqual(await handleCompatFoldKeys("agent", context, unavailable), empty);
  assert.deepEqual(await handleCompatFoldKeys("provider:subagent", context, installed), empty);
  assert.deepEqual(calls, []);
  assert.deepEqual(await handleCompatFoldKeys("agent", context, installed), empty);
  assert.deepEqual(calls, [tailCall]);
});
