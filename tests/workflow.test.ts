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
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { readPage } from "../browser";
import type { Run } from "../contract";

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
  return {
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

it("collects concurrent evidence, steers the real SDK target and publishes a linked vault", async () => {
  const { harness, threads, rpc, start, get, tool } = setup(),
    id = await start();
  const worker = await rpc("assign", {
    runId: id,
    task: "Check published data",
  });
  const r = await get(id);
  expect(r.members).toHaveLength(2);
  expect(threads.get("t1")?.parentThreadId).toBe("t0");
  await expect(
    rpc("assign", { runId: id, task: "Exceed slot count" }),
  ).rejects.toThrow(/occupied/);
  await rpc("steer", {
    runId: id,
    memberId: worker,
    message: "Use primary sources",
  });
  expect(harness.sdk.callsTo("threads.send")[0][0]).toMatchObject({
    threadId: "t1",
    mode: "steer-if-active",
  });
  vi.mocked(readPage).mockResolvedValue({
    url: "https://example.org/study",
    title: "Evidence",
    excerpt: "A result.",
    text: "A result.",
    total: 9,
    links: [],
  });
  const { sourceId } = await tool("t1", "research_read", {
    url: "https://example.org/study",
  });
  const note = { sourceId, limitation: "Small sample", tags: ["methods"] };
  await Promise.all([
    tool("t0", "research_note", { ...note, summary: "Lead note" }),
    tool("t1", "research_note", { ...note, summary: "Collector note" }),
  ]);
  const report = {
    overview: "One study reported a result.",
    findings: [{ claim: "The sample was small.", sourceIds: [sourceId] }],
    gaps: ["Replication"],
  };
  await expect(tool("t1", "research_publish", report)).rejects.toThrow(/lead/);
  await expect(tool("t0", "research_publish", report)).rejects.toThrow(
    /still working/,
  );
  await harness.behavior.emitThreadEvent("thread.idle", {
    thread: { ...threads.get("t1")!, status: "idle", updatedAt: 10 },
    lastAssistantText: "Complete.",
  });
  await expect(
    tool("t0", "research_publish", {
      ...report,
      findings: [{ claim: "Wrong", sourceIds: ["missing"] }],
    }),
  ).rejects.toThrow(/unknown source/);
  await tool("t0", "research_publish", report);
  const saved = await get(id);
  expect(saved.status).toBe("published");
  expect(saved.sources[0].notes).toHaveLength(2);
  expect(existsSync(join(saved.vault, ".obsidian"))).toBe(true);
  const synthesis = readFileSync(join(saved.vault, "Synthesis.md"), "utf8");
  const linked = /\[\[(Sources\/[^|]+)\|/.exec(synthesis)![1];
  expect(readFileSync(join(saved.vault, linked + ".md"), "utf8")).toContain(
    "https://example.org/study",
  );
  expect(readdirSync(join(saved.vault, "Assignments"))).toHaveLength(2);
  await rpc("steer", {
    runId: id,
    memberId: saved.members[0].id,
    message: "Review the limitations.",
  });
  expect((await get(id)).status).toBe("open");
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
