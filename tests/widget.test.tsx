// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { contract, type Board } from "../contract";
import { progressOf } from "../widget";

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
