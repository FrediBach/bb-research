// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { contract, healthOf, STALL_GRACE_MS, type Board, type Member } from "../contract";
import { progressOf, until } from "../widget";

const at = "2026-01-01T00:00:00Z";
const ticket = (id: string, status: Board["tickets"][number]["status"]) => ({
  id,
  title: "Ticket " + id,
  description: "Find records.",
  status,
  parentId: null,
  memberId: null,
  createdAt: at,
  updatedAt: at,
  result: null,
  review: "",
  nudged: false,
  events: [],
});
const board: Board = {
  id: "run",
  title: "Poster history",
  status: "open",
  paused: false,
  maxCollectors: 2,
  team: { lead: null, worker: null, reviewer: null },
  members: [],
  tickets: [
    ticket("T-1", "done"),
    ticket("T-2", "doing"),
    ticket("T-3", "todo"),
    ticket("T-4", "done"),
    ticket("T-5", "cancelled"),
  ],
  browsing: [],
  reviews: [],
  sources: [],
};
const summary = (status: Board["status"], id = "run") => ({
  id,
  title: "Poster history",
  projectId: "p",
  createdAt: at,
  updatedAt: at,
  status,
  sourceCount: 0,
  collectorCount: 2,
});

// Node 25 ships a stub localStorage that shadows jsdom's; use an in-memory one.
beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, String(v)),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
  });
});

it("derives the phase and completion from the board", () => {
  expect(progressOf(board)).toMatchObject({ done: 2, total: 4, pct: 50, phase: "Researching" });
  expect(progressOf({ ...board, tickets: [] }).phase).toBe("Planning");
  expect(progressOf({ ...board, status: "review" }).phase).toMatch(/^Final review/);
  expect(progressOf({ ...board, status: "published" }).pct).toBe(100);
});

it("floats open investigations, opens them, and collapses", async () => {
  const app = await loadPluginApp(() => import("../app"));
  const overlay = app.appOverlays.find((o) => o.id === "research-progress")!;
  const slot = renderSlot(overlay, {}, {
    experimental_rpcContract: contract,
    rpc: { list: () => [summary("open")], board: () => board },
  });
  try {
    await slot.findByText("Poster history");
    slot.getByText("Researching · 1 investigation");
    slot.getByText("2/4 tickets");
    fireEvent.click(slot.getByText("Poster history"));
    expect(JSON.stringify(slot.inspection.navigateCalls)).toContain("run");
    fireEvent.click(slot.getByLabelText("Collapse"));
    expect(slot.queryByText("Poster history")).toBeNull();
    expect(JSON.parse(window.localStorage.getItem("bb-research:widget")!).open).toBe(false);
  } finally {
    slot.lifecycle.unmount();
  }
});

it("stays hidden when nothing is running", async () => {
  const app = await loadPluginApp(() => import("../app"));
  const overlay = app.appOverlays.find((o) => o.id === "research-progress")!;
  const slot = renderSlot(overlay, {}, {
    experimental_rpcContract: contract,
    rpc: { list: () => [summary("published")], board: () => board },
  });
  try {
    await new Promise((r) => setTimeout(r, 50));
    expect(slot.queryByLabelText("Research progress")).toBeNull();
  } finally {
    slot.lifecycle.unmount();
  }
});

const member = (over: Partial<Member>): Member => ({
  id: "m",
  threadId: "t",
  role: "collector",
  execution: null,
  task: "Worker 1",
  state: "active",
  detail: "",
  observedAt: 0,
  ...over,
});
const reset = "2026-12-06T16:49:59.979Z";

it("derives investigation health from its threads", () => {
  const now = Date.parse("2026-12-06T12:00:00Z");
  const lead = member({ id: "lead", role: "lead", state: "idle", observedAt: now });
  const limited = member({
    paused: "capacity",
    state: "idle",
    providerId: "claude-code",
    detail: "Current session reached. Resets " + reset + ".",
  });
  const h = (members: Member[], over: Partial<Board> = {}) =>
    healthOf({ ...board, members, ...over }, now);
  expect(h([lead, member({})]).state).toBe("running");
  expect(h([lead, limited, member({ id: "w2" })])).toMatchObject({
    state: "limited",
    resetsAt: Date.parse(reset),
  });
  expect(h([lead, limited])).toMatchObject({ state: "stalled", text: "Stalled · provider limit reached" });
  // Short idle gaps are hand-offs, not stalls.
  expect(h([lead]).state).toBe("running");
  expect(h([{ ...lead, observedAt: now - STALL_GRACE_MS }]).text).toBe("Stalled · no thread is working");
  expect(h([lead, member({})], { paused: true }).state).toBe("paused");
  expect(h([lead], { status: "published" }).state).toBe("done");
  expect(h([lead, { ...limited, state: "archived" }]).state).toBe("running");
  expect(until(now + 125 * 60_000, now)).toBe("2h 5m");
  expect(until(now - 1, now)).toBe("now");
});

it("shows provider usage and restarts a stalled investigation from the widget", async () => {
  const app = await loadPluginApp(() => import("../app"));
  const overlay = app.appOverlays.find((o) => o.id === "research-progress")!;
  const resume = vi.fn(() => "restarted");
  const pause = vi.fn(() => "paused");
  const stalled: Board = {
    ...board,
    members: [
      member({ id: "lead", role: "lead", state: "idle", providerId: "claude-code" }),
      member({
        paused: "capacity",
        state: "idle",
        providerId: "claude-code",
        detail: "Current session reached. Resets " + new Date(Date.now() + 90 * 60_000).toISOString() + ".",
      }),
    ],
    team: { lead: null, worker: { providerId: "codex", model: "gpt", reasoningLevel: "high" }, reviewer: null },
  };
  const slot = renderSlot(overlay, {}, {
    experimental_rpcContract: contract,
    rpc: {
      list: () => [summary("open")],
      board: () => stalled,
      usage: () => ({
        checkedAt: 1,
        providers: [
          {
            providerId: "claude-code",
            status: "ok",
            planLabel: "Pro",
            message: "",
            windows: [{ label: "Current session", usedPercent: 100, resetsAt: null }],
          },
          { providerId: "codex", status: "error", planLabel: null, message: "Signed out", windows: [] },
        ],
      }),
      resume,
      pause,
    },
  });
  try {
    await slot.findByText("Current session");
    slot.getByText("100%");
    slot.getByText("Limit reached");
    slot.getByText("Usage unavailable · Signed out");
    slot.getByText("1 stalled");
    expect(slot.getByRole("status").textContent).toMatch(/^Stalled · provider limit reached · resets in 1h 30m$/);
    fireEvent.click(slot.getByText("Restart"));
    await vi.waitFor(() => expect(resume).toHaveBeenCalledWith({ runId: "run" }));
    fireEvent.click(slot.getByText("Pause"));
    await vi.waitFor(() => expect(pause).toHaveBeenCalledWith({ runId: "run" }));
    // The header keeps flagging the stall while collapsed.
    fireEvent.click(slot.getByLabelText("Collapse"));
    expect(slot.queryByText("Current session")).toBeNull();
    slot.getByText("1 stalled");
  } finally {
    slot.lifecycle.unmount();
  }
});
