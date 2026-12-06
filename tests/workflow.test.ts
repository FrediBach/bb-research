import {
  mkdtempSync,
  readFileSync,
  rmSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeQueueEntry,
  makeThreadResponse,
  makeTurnFailedEvent,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { readPage } from "../browser";
import { healthOf, labOf, type Board, type Run } from "../contract";

vi.mock("../media", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media")>()),
  downloadImage: vi.fn(),
}));
vi.mock("../browser", () => ({ searchWeb: vi.fn(), readPage: vi.fn() }));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
function setup() {
  const root = mkdtempSync(join(tmpdir(), "research-test-"));
  const threads = new Map<string, ReturnType<typeof makeThreadResponse>>();
  const { bb, harness } = createFakePluginHost({
    pluginId: "research",
    settings: { vaultDirectory: root },
    agentSkillIds: ["research"],
  });
  plugin(bb);
  harness.sdk.stub("plugins.list", async () => ({
    plugins: [{ id: "research", rootDir: root }],
  }));
  harness.sdk.stub("threads.spawn", async (args) => {
    const t = makeThreadResponse({
      id: "t" + threads.size,
      projectId: "p",
      status: "active",
      originPluginId: "research",
      environmentId: "env",
      parentThreadId:
        (args as { parentThreadId?: string }).parentThreadId ?? null,
    });
    threads.set(t.id, t);
    return t;
  });
  harness.sdk.stub("threads.get", async ({ threadId }) =>
    threads.get(threadId)!,
  );
  harness.sdk.stub("threads.queue.list", async () => []);
  harness.sdk.stub("threads.events.list", async () => []);
  harness.sdk.stub("threads.send", async () => ({
    ok: true,
    delivery: "sent",
    messageSequence: null,
  }));
  cleanups.push(async () => {
    await harness.lifecycle.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const rpc = harness.behavior.callRpc.bind(harness.behavior);
  // Workers start asynchronously; wait until the board records the thread.
  const joined = (threadId: string) =>
    vi.waitFor(async () =>
      expect(await rpc("membership", { threadId })).toBeTruthy(),
    );
  return {
    joined,
    root,
    harness,
    threads,
    rpc,
    start: () =>
      rpc("start", {
        brief: "What do the sources say?",
        projectId: "p",
        maxCollectors: 1,
      }) as Promise<string>,
    get: (id: string) => rpc("run", { id }) as Promise<Run>,
    async tool(threadId: string, name: string, input: unknown) {
      return JSON.parse(
        String(
          await harness.behavior.callAgentTool(name, input, {
            threadId,
            projectId: "p",
          }),
        ),
      );
    },
  };
}

const page = (url: string, title = "Evidence") => ({
  url,
  title,
  excerpt: "A result.",
  text: "A result.",
  total: 9,
  links: [],
  images: [],
  base: "https://example.org/",
  screenshot: Buffer.from("jpeg"),
});
const claude = {
  providerId: "claude-code",
  model: "claude-opus-5-5",
  reasoningLevel: "high",
};
function catalogs(harness: ReturnType<typeof setup>["harness"]) {
  harness.sdk.stub("providers.list", async () => [
    { id: "claude-code", available: true },
    { id: "codex", available: true },
    { id: "acp-grok", available: false },
  ]);
  harness.sdk.stub("providers.models", async (args) => {
    const id = (args as { providerId: string }).providerId;
    const effort = (e: string) => ({ reasoningEffort: e, description: e });
    return {
      modelLoadError: null,
      providers: [],
      permissionCeiling: "full",
      models:
        id === "codex"
          ? [
              {
                id: "gpt-6.2-astra",
                model: "gpt-6.2-astra",
                isDefault: true,
                defaultReasoningEffort: "medium",
                supportedReasoningEfforts: ["low", "high", "xhigh", "max", "ultra"].map(effort),
              },
            ]
          : [
              {
                id: "claude-opus-5-5",
                model: "claude-opus-5-5",
                isDefault: true,
                defaultReasoningEffort: "high",
                supportedReasoningEfforts: ["low", "high", "max"].map(effort),
              },
            ],
    };
  });
}

it("runs tickets through the board, wakes workers, and gates publication on a cross-lab review", async () => {
  const { joined, harness, threads, rpc, get, tool } = setup();
  catalogs(harness);
  const id = (await rpc("start", {
    brief: "What do the sources say?",
    projectId: "p",
    maxCollectors: 1,
    team: { lead: claude, worker: null, reviewer: null },
  })) as string;
  expect(harness.sdk.callsTo("threads.spawn")[0][0]).toMatchObject({
    providerId: "claude-code",
    model: "claude-opus-5-5",
    reasoningLevel: "high",
  });
  await expect(tool("t0", "research_claim", {})).rejects.toThrow(/workers/);
  const created = await tool("t0", "research_tickets_create", {
    tickets: [
      { title: "Published data", description: "Find the published data." },
      { title: "Methods", description: "Check the methods." },
    ],
  });
  expect(created.created.map((t: { id: string }) => t.id)).toEqual(["T-1", "T-2"]);
  expect(created.display).toBe('::research-board{run="' + id + '"}');
  // One slot: exactly one worker starts, as a child of the lead, inheriting
  // the lead's harness.
  await joined("t1");
  expect(threads.get("t1")?.parentThreadId).toBe("t0");
  expect(harness.sdk.callsTo("threads.spawn")[1][0]).toMatchObject({
    providerId: "claude-code",
    parentNotifications: "auto",
  });
  const claimed = await tool("t1", "research_claim", {});
  expect(claimed.ticket).toMatchObject({ id: "T-1", title: "Published data" });
  vi.mocked(readPage).mockResolvedValue(page("https://example.org/study"));
  const read = await tool("t1", "research_read", {
    url: "https://example.org/study",
  });
  expect(read.display).toMatch(/^::stagehand\{run="[^"]+" browse="B-[^"]+"\}$/);
  await tool("t1", "research_note", {
    sourceId: read.sourceId,
    summary: "Worker note",
    limitation: "Small sample",
    tags: ["methods"],
  });
  let board = (await rpc("board", { id })) as Board;
  expect(board.browsing[0]).toMatchObject({
    kind: "read",
    status: "done",
    ticketId: "T-1",
    sourceId: read.sourceId,
    screenshot: expect.stringMatching(/^B-/),
  });
  expect(board.tickets[0].events.map((e) => e.kind)).toEqual([
    "created",
    "claimed",
    "read",
    "note",
  ]);
  await expect(
    tool("t1", "research_submit", {
      ticketId: "T-1",
      summary: "Found it",
      sourceIds: ["S-missing"],
    }),
  ).rejects.toThrow(/Unknown source/);
  await tool("t1", "research_submit", {
    ticketId: "T-1",
    summary: "Found it",
    sourceIds: [read.sourceId],
  });
  // The worker's turn ends: BB notifies the lead, and the dispatcher wakes
  // the idle worker for the remaining backlog ticket.
  await harness.behavior.emitThreadEvent("thread.idle", {
    thread: { ...threads.get("t1")!, status: "idle", updatedAt: 10 },
    lastAssistantText: "Submitted T-1.",
  });
  await vi.waitFor(() =>
    expect(
      harness.sdk
        .callsTo("threads.send")
        .some(([a]) => (a as { threadId: string }).threadId === "t1"),
    ).toBe(true),
  );
  expect(threads.size).toBe(2);
  const reviewed = await tool("t0", "research_ticket_review", {
    ticketId: "T-1",
    decision: "follow_up",
    note: "Good, but check the replication.",
    followUps: [{ title: "Replication", description: "Find a replication." }],
  });
  expect(reviewed).toMatchObject({ status: "done", created: ["T-3"] });
  const report = {
    overview: "One study reported a result.",
    findings: [{ claim: "The sample was small.", sourceIds: [read.sourceId] }],
    gaps: ["Replication"],
  };
  await expect(tool("t0", "research_publish", report)).rejects.toThrow(
    /Settle the board first.*T-2 \(todo\).*T-3 \(todo\)/,
  );
  for (const ticketId of ["T-2", "T-3"]) {
    expect((await tool("t1", "research_claim", {})).ticket.id).toBe(ticketId);
    await tool("t1", "research_submit", {
      ticketId,
      summary: "Done",
      sourceIds: [read.sourceId],
    });
    await tool("t0", "research_ticket_review", { ticketId, decision: "accept" });
  }
  await harness.behavior.emitThreadEvent("thread.idle", {
    thread: { ...threads.get("t1")!, status: "idle", updatedAt: 20 },
    lastAssistantText: "Done.",
  });
  expect((await tool("t1", "research_claim", {})).ticket).toBeNull();
  // research_publish hands the draft to a reviewer from another lab.
  const requested = await tool("t0", "research_publish", report);
  expect(requested).toMatchObject({ status: "review", round: 1 });
  expect(harness.sdk.callsTo("threads.spawn")[2][0]).toMatchObject({
    providerId: "codex",
    model: "gpt-6.2-astra",
    reasoningLevel: "xhigh",
    parentThreadId: "t0",
  });
  let run = await get(id);
  expect(run).toMatchObject({ status: "review", report: null });
  expect(run.reviews[0]).toMatchObject({ lab: "OpenAI", leadLab: "Anthropic" });
  await expect(
    tool("t0", "research_tickets_create", {
      tickets: [{ title: "Late", description: "Too late." }],
    }),
  ).rejects.toThrow(/final review is in progress/);
  await expect(
    tool("t0", "research_review_submit", {
      verdict: "approve",
      summary: "Fine",
      issues: [],
    }),
  ).rejects.toThrow(/reviewer/);
  await tool("t2", "research_review_submit", {
    verdict: "revise",
    summary: "The claim overstates a single study.",
    issues: [
      { severity: "major", text: "Overclaim", sourceIds: [read.sourceId, "S-x"] },
    ],
  });
  run = await get(id);
  expect(run.status).toBe("open");
  expect(run.reviews[0].issues[0].sourceIds).toEqual([read.sourceId]);
  // The revised draft goes back to the same reviewer thread.
  await harness.behavior.emitThreadEvent("thread.idle", {
    thread: { ...threads.get("t2")!, status: "idle", updatedAt: 30 },
    lastAssistantText: "Revise.",
  });
  const sends = harness.sdk.callsTo("threads.send").length;
  await tool("t0", "research_publish", {
    ...report,
    findings: [{ claim: "One small study found it.", sourceIds: [read.sourceId] }],
  });
  expect(harness.sdk.callsTo("threads.send")[sends][0]).toMatchObject({
    threadId: "t2",
  });
  expect(threads.size).toBe(3);
  await tool("t2", "research_review_submit", {
    verdict: "approve",
    summary: "Now proportionate.",
    issues: [],
  });
  const saved = await get(id);
  expect(saved.status).toBe("published");
  expect(saved.report?.findings[0].claim).toBe("One small study found it.");
  expect(saved.sources[0].notes).toHaveLength(1);
  expect(existsSync(join(saved.vault, ".obsidian"))).toBe(true);
  const synthesis = readFileSync(join(saved.vault, "Synthesis.md"), "utf8");
  const linked = /\[\[(Sources\/[^|]+)\|/.exec(synthesis)![1];
  expect(readFileSync(join(saved.vault, linked + ".md"), "utf8")).toContain(
    "https://example.org/study",
  );
  const boardNote = readFileSync(join(saved.vault, "Board.md"), "utf8");
  expect(boardNote).toContain("T-3 · Replication");
  expect(boardNote).toContain("Follow-up of T-1");
  expect(readFileSync(join(saved.vault, "Final review.md"), "utf8")).toContain(
    "Round 2 · approve",
  );
  expect(readdirSync(join(saved.vault, "Assignments"))).toHaveLength(3);
  board = (await rpc("board", { id })) as Board;
  expect(board.reviews.map((r) => r.verdict)).toEqual(["revise", "approve"]);
  await rpc("steer", {
    runId: id,
    memberId: saved.members[0].id,
    message: "Review the limitations.",
  });
  expect((await get(id)).status).toBe("open");
});

it("reminds a worker that ends its turn holding a ticket, then auto-submits it", async () => {
  const { joined, harness, threads, rpc, start, get, tool } = setup(),
    id = await start();
  await tool("t0", "research_tickets_create", {
    tickets: [{ title: "Data", description: "Find data." }],
  });
  await joined("t1");
  await tool("t1", "research_claim", {});
  vi.mocked(readPage).mockResolvedValue(page("https://example.org/data"));
  const { sourceId } = await tool("t1", "research_read", {
    url: "https://example.org/data",
  });
  const idle = (updatedAt: number, text: string) =>
    harness.behavior.emitThreadEvent("thread.idle", {
      thread: { ...threads.get("t1")!, status: "idle", updatedAt },
      lastAssistantText: text,
    });
  await idle(10, "Still looking.");
  await vi.waitFor(async () =>
    expect((await get(id)).tickets[0].nudged).toBe(true),
  );
  expect(harness.sdk.callsTo("threads.send").at(-1)![0]).toMatchObject({
    threadId: "t1",
    input: [{ text: expect.stringContaining("You still hold T-1") }],
  });
  await idle(20, "The data shows X.");
  await vi.waitFor(async () =>
    expect((await get(id)).tickets[0]).toMatchObject({
      status: "review",
      result: { summary: "The data shows X.", sourceIds: [sourceId] },
    }),
  );
  expect((await rpc("board", { id })) as Board).toBeTruthy();
});

it("returns a failed worker's ticket to the backlog and starts a replacement", async () => {
  const { joined, harness, threads, start, get, tool } = setup(),
    id = await start();
  await tool("t0", "research_tickets_create", {
    tickets: [{ title: "Data", description: "Find data." }],
  });
  await joined("t1");
  await tool("t1", "research_claim", {});
  await harness.behavior.emitThreadEvent("thread.deleted", {
    thread: { ...threads.get("t1")!, deletedAt: 5, updatedAt: 5 },
  });
  await joined("t2");
  const run = await get(id);
  expect(run.tickets[0].status).toBe("todo");
  expect(run.tickets[0].events.at(-1)).toMatchObject({ kind: "released" });
  expect((await tool("t2", "research_claim", {})).ticket.id).toBe("T-1");
});

it("pauses a capacity-limited worker once and cancels its existing and late retries", async () => {
  const { joined, harness, threads, start, get, tool } = setup();
  const id = await start();
  await tool("t0", "research_tickets_create", {
    tickets: [{ title: "Data", description: "Find data." }],
  });
  await joined("t1");
  await tool("t1", "research_claim", {});

  const errorInfo = { category: "rate-limit" as const, providerCode: "rate_limit_event", httpStatusCode: 429 };
  harness.sdk.stub("threads.events.list", async ({ types }: { types: string[] }) =>
    types.includes("provider/error") ? [{
      type: "provider/error", seq: 3, data: { message: "Provider error", errorInfo },
    }] : []);
  const retry = makeQueueEntry({
    id: "existing-retry", threadId: "t1", originPluginId: null,
    payload: { kind: "retry", attempt: 2, reason: "Rate limited", retryOfTurnRequestId: "req-1" },
  });
  const userMessage = makeQueueEntry({ id: "user-message", threadId: "t1", originPluginId: null });
  const childNotice = makeQueueEntry({ id: "notice", threadId: "t1",
    systemNotice: { kind: "child-outcome-batch", subject: null } });
  const queue = new Map([retry, childNotice, userMessage].map((row) => [row.id, row]));
  harness.sdk.stub("threads.queue.list", async () => [...queue.values()]);
  harness.sdk.stub("threads.queuedMessages.delete", async ({ queuedMessageId }) => {
    expect(queue.delete(queuedMessageId)).toBe(true);
    return { ok: true };
  });
  harness.sdk.stub("threads.stop", async () => ({ ok: true, status: "idle" }));

  await harness.behavior.emitThreadEvent("thread.failed", {
    thread: { ...threads.get("t1")!, status: "error", updatedAt: 10 },
    error: "Provider error",
  });
  await vi.waitFor(async () => expect((await get(id)).members[1])
    .toMatchObject({ paused: "capacity", state: "idle" }));
  expect([...queue.keys()]).toEqual(["user-message"]);
  await harness.behavior.emitThreadEvent("turn.failed", makeTurnFailedEvent({ threadId: "t1", errorInfo }));
  await harness.behavior.emitThreadEvent("thread.idle", {
    thread: { ...threads.get("t1")!, status: "idle", updatedAt: 11 }, lastAssistantText: null,
  });
  const lateRetry = { ...retry, id: "late-retry" };
  queue.set(lateRetry.id, lateRetry);
  await harness.behavior.emitThreadEvent("message.queued", { entry: lateRetry });
  await harness.behavior.emitThreadEvent("message.queued", { entry: userMessage });
  await vi.waitFor(() => expect([...queue.keys()]).toEqual(["user-message"]));
  const run = await get(id);
  expect(run.tickets[0].status).toBe("todo");
  expect(run.tickets[0].events.filter((e) => e.kind === "released")).toHaveLength(1);
  expect(harness.sdk.callsTo("threads.stop")).toHaveLength(1);
  expect(harness.sdk.callsTo("threads.queuedMessages.delete")).toHaveLength(3);
  expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(2);
});

it("recovers an active capacity-limited worker on reload before dispatching more work", async () => {
  const { joined, harness, threads, start, tool } = setup();
  const id = await start();
  await tool("t0", "research_tickets_create", {
    tickets: [{ title: "Data", description: "Find data." }],
  });
  await joined("t1");
  await tool("t1", "research_claim", {});
  const next = await harness.lifecycle.reload(plugin);
  const { sdk, behavior } = next.harness;
  sdk.stub("subscribe", () => () => {});
  sdk.stub("threads.list", async ({ archived }) => archived ? [] : [...threads.values()]);
  sdk.stub("threads.events.list", async ({ threadId, types }: { threadId: string; types: string[] }) => {
    if (threadId !== "t1") return [];
    if (types.includes("provider/rateLimits/updated")) return [{
      type: "provider/rateLimits/updated", seq: 12,
      data: { rateLimits: {
        status: "blocked", kind: "subscription-window",
        windows: [{ status: "blocked", label: "Five-hour limit", resetsAtMs: Date.now() + 3600_000 }],
      } },
    }];
    return [{ type: "turn/started", seq: 100 }];
  });
  sdk.stub("threads.stop", async () => ({ ok: true, status: "idle" }));
  sdk.stub("threads.queue.list", async () => []);
  const service = behavior.runService("recover-investigations");
  try {
    await vi.waitFor(async () => {
      const run = await behavior.callRpc("run", { id }) as Run;
      expect(run.members[1]).toMatchObject({ state: "idle", paused: "capacity", detail: expect.stringContaining("Five-hour") });
      expect(run.tickets[0].status).toBe("todo");
      expect(sdk.callsTo("threads.list")).toHaveLength(2);
    });
    expect(sdk.callsTo("threads.stop")).toHaveLength(1);
    expect(sdk.callsTo("threads.send")).toHaveLength(0);
    expect(sdk.callsTo("threads.spawn")).toHaveLength(0);
  } finally {
    service.controller.abort();
    await service.done;
  }
  const reloaded = await next.harness.lifecycle.reload(plugin);
  try {
    const run = await reloaded.harness.behavior.callRpc("run", { id }) as Run;
    expect(run.members).toHaveLength(2);
    expect(run.members[1].paused).toBe("capacity");
  } finally {
    await reloaded.harness.lifecycle.dispose();
  }
});

it("interrupts an active worker on a live quota update and can dispatch on a different provider", async () => {
  const { harness, threads, joined, start, get, rpc, tool } = setup();
  const id = await start();
  await tool("t0", "research_tickets_create", {
    tickets: [{ title: "Data", description: "Find data." }],
  });
  await joined("t1");
  await tool("t1", "research_claim", {});
  type Update = { id: string; metadata: { eventTypes: string[] } };
  let update!: (event: Update) => void;
  harness.sdk.stub("subscribe", ({ callback }: { callback: typeof update }) => {
    update = callback;
    return () => {};
  });
  harness.sdk.stub("threads.list", async ({ archived }) => archived ? [] : [...threads.values()]);
  harness.sdk.stub("threads.stop", async () => ({ ok: true, status: "idle" }));
  const service = harness.behavior.runService("recover-investigations");
  try {
    await vi.waitFor(() => expect(harness.sdk.callsTo("threads.list")).toHaveLength(2));
    harness.sdk.stub("threads.events.list", async ({ types }: { types: string[] }) =>
      types.includes("provider/rateLimits/updated") ? [{
        seq: 10, type: "provider/rateLimits/updated",
        data: { rateLimits: { status: "blocked", windows: [] } },
      }] : []);
    update({ id: "t1", metadata: { eventTypes: ["provider/rateLimits/updated"] } });
    await vi.waitFor(async () =>
      expect((await get(id)).members[1]).toMatchObject({ paused: "capacity", state: "idle" }));
    expect(threads.size).toBe(2);
    await rpc("configure", { runId: id, team: { lead: null, worker: claude, reviewer: null } });
    await joined("t2");
    expect(harness.sdk.callsTo("threads.spawn").at(-1)?.[0]).toMatchObject({ providerId: "claude-code" });
    expect((await tool("t2", "research_claim", {})).ticket.id).toBe("T-1");
  } finally {
    service.controller.abort();
    await service.done;
  }
});

it("releases a manually stopped worker before BB confirms the interrupt and allows another stop", async () => {
  const { joined, harness, threads, rpc, start, get, tool } = setup(),
    id = await start();
  await tool("t0", "research_tickets_create", {
    tickets: [{ title: "Data", description: "Find data." }],
  });
  await joined("t1");
  await tool("t1", "research_claim", {});
  const worker = (await get(id)).members[1];
  let rejectStop!: (error: Error) => void;
  harness.sdk.stub("threads.stop", () =>
    new Promise((_resolve, reject) => { rejectStop = reject; }),
  );
  const stopped = rpc("stop", { runId: id, memberId: worker.id });
  await vi.waitFor(() => expect(rejectStop).toBeDefined());
  expect((await get(id)).tickets[0].status).toBe("todo");
  await expect(tool("t1", "research_claim", {})).rejects.toThrow(/paused/);
  const failed = expect(stopped).rejects.toThrow(/Try Stop again/);
  rejectStop(new Error("machine disconnected"));
  await failed;
  await harness.behavior.emitThreadEvent("thread.idle", {
    thread: { ...threads.get("t1")!, status: "idle", updatedAt: 20 },
    lastAssistantText: null,
  });
  expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  expect((await get(id)).members[1].paused).toBe("manual");

  harness.sdk.stub("threads.stop", async () => ({ ok: true, status: "idle" }));
  const lookups = harness.sdk.callsTo("threads.get").length;
  expect(await rpc("stop", { runId: id, memberId: worker.id })).toBe("idle");
  expect(harness.sdk.callsTo("threads.get")).toHaveLength(lookups);
  expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(2);
  const next = await harness.lifecycle.reload(plugin);
  try {
    const run = await next.harness.behavior.callRpc("run", { id }) as Run;
    expect(run.members[1]).toMatchObject({ paused: "manual", state: "idle" });
  } finally {
    await next.harness.lifecycle.dispose();
  }
});

it("restores a manual pause if a direction fails and resumes on successful delivery", async () => {
  const { harness, rpc, start, get, tool } = setup(), id = await start();
  const memberId = (await get(id)).members[0].id;
  harness.sdk.stub("threads.stop", async () => ({ ok: true, status: "stopping" }));
  expect(await rpc("stop", { runId: id, memberId })).toBe("stopping");
  harness.sdk.stub("threads.send", async () => { throw new Error("offline"); });
  const inputs = { runId: id, memberId, message: "Resume the investigation." };
  await expect(rpc("steer", inputs)).rejects.toThrow("offline");
  expect((await get(id)).members[0]).toMatchObject({ paused: "manual", state: "stopping" });
  harness.sdk.stub("threads.send", async () => ({
    ok: true, delivery: "sent", messageSequence: null,
  }));
  await rpc("steer", inputs);
  expect((await get(id)).members[0].paused).toBeUndefined();
  await expect(tool("t0", "research_status", {})).resolves.toBeTruthy();
});

it("honors a manual BB thread interruption without a second interrupt or a worker nudge", async () => {
  const { joined, harness, threads, start, get, tool } = setup(),
    id = await start();
  await tool("t0", "research_tickets_create", {
    tickets: [{ title: "Data", description: "Find data." }],
  });
  await joined("t1");
  await tool("t1", "research_claim", {});
  harness.sdk.stub("threads.events.list", async (
    { types, threadId }: { types: string[]; threadId: string },
  ) =>
    threadId === "t1" && types.includes("system/thread/interrupted")
      ? [{
          type: "system/thread/interrupted",
          createdAt: 10,
          seq: 5,
          data: { reason: "manual-stop" },
        }]
      : [],
  );
  await harness.behavior.emitThreadEvent("thread.idle", {
    thread: { ...threads.get("t1")!, status: "idle", updatedAt: 10 },
    lastAssistantText: "Partial research.",
  });
  await vi.waitFor(async () => {
    const run = await get(id);
    expect(run.members[1].paused).toBe("manual");
    expect(run.tickets[0]).toMatchObject({ status: "todo", nudged: false, result: null });
  });
  expect(harness.sdk.callsTo("threads.stop")).toHaveLength(0);
  expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
});

it("identifies model labs across harnesses", () => {
  expect(labOf("claude-code", "claude-opus-5-5")).toBe("Anthropic");
  expect(labOf("codex", "gpt-6.2-astra")).toBe("OpenAI");
  expect(labOf("pi", "gemini-3-pro")).toBe("Google");
  expect(labOf("pi", "openai/o4-mini")).toBe("OpenAI");
  expect(labOf("acp-grok", "")).toBe("xAI");
  expect(labOf("custom", "mystery")).toBe("Unknown");
});

it("retains a failed launch and retries the same assignment", async () => {
  const { harness, rpc, start, get } = setup();
  harness.sdk.stub("threads.spawn", async () => {
    throw new Error("Provider unavailable");
  });
  const id = await start();
  const failed = (await get(id)).members[0];
  expect(failed).toMatchObject({ state: "failed", threadId: null });
  harness.sdk.stub("threads.spawn", async () =>
    makeThreadResponse({
      id: "retry",
      originPluginId: "research",
      projectId: "p",
      status: "active",
    }),
  );
  await rpc("retry", { runId: id, memberId: failed.id });
  expect((await get(id)).members).toMatchObject([
    { id: failed.id, threadId: "retry", state: "active" },
  ]);
});

it("reconciles missing threads and preserves the vault after reload", async () => {
  const { harness, rpc, start, get } = setup(),
    id = await start();
  const vault = (await get(id)).vault;
  const next = await harness.lifecycle.reload(plugin);
  next.harness.sdk.stub("subscribe", () => () => {});
  next.harness.sdk.stub("threads.list", async () => []);
  const service = next.harness.behavior.runService("recover-investigations");
  try {
    await vi.waitFor(async () =>
      expect(
        ((await next.harness.behavior.callRpc("run", { id })) as Run).members[0]
          .state,
      ).toBe("deleted"),
    );
    expect(await next.harness.behavior.callRpc("export", { runId: id })).toBe(
      vault,
    );
  } finally {
    service.controller.abort();
    await service.done;
    await next.harness.lifecycle.dispose();
  }
});

it("repairs a pending vault export when the plugin restarts", async () => {
  const { root, harness, rpc, start, get } = setup();
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const unavailable = join(root, "offline-volume");
  writeFileSync(unavailable, "occupied");
  await harness.behavior.setSettings({ vaultDirectory: unavailable });
  const id = await start();
  expect((await get(id)).exportError).toBeTruthy();
  rmSync(unavailable);
  mkdirSync(unavailable);
  const next = await harness.lifecycle.reload(plugin);
  next.harness.sdk.stub("subscribe", () => () => {});
  next.harness.sdk.stub("threads.list", async () => []);
  const service = next.harness.behavior.runService("recover-investigations");
  try {
    await vi.waitFor(async () => {
      const r = (await next.harness.behavior.callRpc("run", { id })) as Run;
      expect(r.exportError).toBeNull();
      expect(existsSync(join(r.vault, "Home.md"))).toBe(true);
    });
  } finally {
    service.controller.abort();
    await service.done;
    await next.harness.lifecycle.dispose();
  }
});

it("collects source-bound image files, deduplicates concurrent saves, and restores vault embeds", async () => {
  const { downloadImage, inspectImage } = await import("../media");
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB1sAAAAASUVORK5CYII=",
    "base64",
  );
  const info = inspectImage(bytes);
  vi.mocked(downloadImage).mockResolvedValue({ ...info, bytes });
  const picture = "https://cdn.example.org/poster.png";
  const { start, get, rpc, tool, harness } = setup(),
    runId = await start();
  vi.mocked(readPage).mockResolvedValue({
    title: "Poster",
    url: "https://example.org/catalogue",
    base: "https://example.org/",
    text: "",
    excerpt: "",
    links: [],
    total: 0,
    images: [{ url: picture, description: "Exhibition poster" }],
    screenshot: null,
  });
  const result = await tool("t0", "research_read", {
    url: "https://example.org/catalogue",
  });
  expect(result.images[0].url).toBe(picture);
  const input = {
    sourceId: result.sourceId,
    url: picture,
    caption: "Exhibition poster",
    credit: "Museum",
    rights: "Artist credit",
  };
  await expect(
    rpc("save_image", {
      ...input,
      runId,
      url: "https://example.org/unrelated.png",
    }),
  ).rejects.toThrow(/returned by a read/);
  const [native] = await Promise.all([
    harness.behavior.callAgentTool("research_save_image", input, {
      threadId: "t0",
      projectId: "p",
    }),
    rpc("save_image", { ...input, runId }),
  ]);
  expect(native).toMatchObject({
    content: [{ type: "text" }, { type: "image", mimeType: "image/png" }],
  });
  const run = await get(runId);
  expect(run.sources[0].images).toHaveLength(1);
  const relative = "Media/" + info.digest + ".png";
  const gallery = readFileSync(join(run.vault, "Image gallery.md"), "utf8");
  expect(gallery).toContain("![[" + relative + "|480]]");
  expect(gallery).toContain("Museum · Artist credit");
  expect(readFileSync(join(run.vault, "Synthesis.md"), "utf8")).toContain(
    "[[Image gallery]]",
  );
  rmSync(join(run.vault, relative));
  await rpc("export", { runId });
  expect(readFileSync(join(run.vault, relative))).toEqual(bytes);
});

it("pauses a whole investigation, holds the backlog, and resumes it", async () => {
  const { joined, harness, rpc, start, get, tool } = setup(),
    id = await start();
  await tool("t0", "research_tickets_create", {
    tickets: [{ title: "Data", description: "Find data." }],
  });
  await joined("t1");
  await tool("t1", "research_claim", {});
  harness.sdk.stub("threads.stop", async () => ({ ok: true, status: "idle" }));
  expect(await rpc("pause", { runId: id })).toBe("paused");
  let run = await get(id);
  expect(run.paused).toBe(true);
  expect(run.members.map((m) => [m.paused, m.state])).toEqual([
    ["manual", "idle"],
    ["manual", "idle"],
  ]);
  expect(run.tickets[0].status).toBe("todo");
  expect(harness.sdk.callsTo("threads.stop")).toHaveLength(2);
  expect((await rpc("list", null) as Run[])[0].paused).toBe(true);

  // New backlog work waits while the investigation is paused.
  await rpc("assign", { runId: id, task: "More data" });
  await new Promise((r) => setTimeout(r, 20));
  expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(2);
  expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  await expect(tool("t1", "research_claim", {})).rejects.toThrow(/paused/);

  expect(await rpc("resume", { runId: id })).toBe("resumed");
  run = await get(id);
  expect(run.paused).toBe(false);
  expect(run.members.every((m) => !m.paused)).toBe(true);
  const sends = harness.sdk.callsTo("threads.send").map(
    ([a]) => a as { threadId: string; input: { text: string }[] },
  );
  expect(sends.map((s) => s.threadId)).toEqual(["t0", "t1"]);
  expect(sends[0].input[0].text).toMatch(/resumed this investigation/);
  expect((await tool("t1", "research_claim", {})).ticket.id).toBe("T-1");
  expect(run.log.map((l) => l.text)).toEqual(expect.arrayContaining([
    "Investigation paused by researcher",
    "Investigation resumed by researcher",
  ]));
});

it("restarts an investigation that stalled on a provider limit", async () => {
  const { joined, harness, threads, rpc, start, get, tool } = setup(),
    id = await start();
  await tool("t0", "research_tickets_create", {
    tickets: [{ title: "Data", description: "Find data." }],
  });
  await joined("t1");
  await tool("t1", "research_claim", {});
  harness.sdk.stub("threads.stop", async () => ({ ok: true, status: "idle" }));
  const errorInfo = { category: "rate-limit" as const, providerCode: "rate_limit_event", httpStatusCode: 429 };
  await harness.behavior.emitThreadEvent("turn.failed", makeTurnFailedEvent({ threadId: "t1", errorInfo }));
  await vi.waitFor(async () =>
    expect((await get(id)).members[1]).toMatchObject({ paused: "capacity", state: "idle" }));
  await harness.behavior.emitThreadEvent("thread.idle", {
    thread: { ...threads.get("t0")!, status: "idle", updatedAt: 30 },
    lastAssistantText: "Waiting for the workers.",
  });
  await vi.waitFor(async () => expect((await get(id)).members[0].state).toBe("idle"));
  const board = await rpc("board", { id }) as Board;
  expect(healthOf(board, Date.now())).toMatchObject({
    state: "stalled",
    text: "Stalled · provider limit reached",
  });
  expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);

  expect(await rpc("resume", { runId: id })).toBe("restarted");
  const run = await get(id);
  expect(run.members[1].paused).toBeUndefined();
  expect(run.members[1].resumedAt).toBeGreaterThan(0);
  const sends = harness.sdk.callsTo("threads.send").map(
    ([a]) => a as { threadId: string; input: { text: string }[] },
  );
  expect(sends.map((s) => s.threadId)).toEqual(["t0", "t1"]);
  expect(sends[0].input[0].text).toMatch(/restarted this investigation/);
  expect(healthOf(await rpc("board", { id }) as Board).state).toBe("running");
  await expect(rpc("resume", { runId: id })).resolves.toBe("restarted");
  expect(harness.sdk.callsTo("threads.send")).toHaveLength(2);
});

it("reports provider usage windows and caches the read", async () => {
  const { harness, rpc } = setup();
  harness.sdk.stub("system.usageLimits", async () => ({
    "claude-code": {
      status: "ok",
      accountEmail: "me@example.org",
      planLabel: "Pro",
      windows: [{ label: "Current session", usedPercent: 97.4, resetsAt: "2026-12-06T16:49:59.979Z" }],
    },
    codex: { status: "error", message: "Token expired", accountEmail: null, planLabel: null },
    "acp-grok": { status: "not_installed" },
  }));
  const usage = await rpc("usage", null) as { providers: unknown[]; checkedAt: number };
  expect(usage.providers).toEqual([
    {
      providerId: "claude-code",
      status: "ok",
      planLabel: "Pro",
      message: "",
      windows: [{ label: "Current session", usedPercent: 97, resetsAt: "2026-12-06T16:49:59.979Z" }],
    },
    { providerId: "codex", status: "error", planLabel: null, message: "Token expired", windows: [] },
  ]);
  expect(usage.checkedAt).toBeGreaterThan(0);
  await rpc("usage", null);
  expect(harness.sdk.callsTo("system.usageLimits")).toHaveLength(1);
});
