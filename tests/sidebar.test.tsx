// @vitest-environment jsdom
import { expect, it } from "vitest";
import { fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { contract, type Board, type Run } from "../contract";

it("steers a selected collector from the route sidebar and navigates to its evidence library", async () => {
  const app = await loadPluginApp(() => import("../app"));
  const panel = app.navPanels[0];
  const now = "2026-01-01T00:00:00Z";
  const run: Run = {
    id: "run",
    title: "Research question",
    brief: "Research question",
    projectId: "p",
    status: "open",
    paused: false,
    createdAt: now,
    updatedAt: now,
    vault: "/tmp/test",
    collectorCount: 1,
    sourceCount: 0,
    maxCollectors: 1,
    exportError: null,
    report: null,
    sources: [],
    log: [],
    team: { lead: null, worker: null, reviewer: null },
    tickets: [],
    browsing: [],
    draft: null,
    reviews: [],
    members: [
      {
        id: "lead",
        threadId: "t0",
        role: "lead",
        task: "Coordinate",
        state: "active",
        detail: "",
        observedAt: 0,
        execution: null,
      },
      {
        id: "worker",
        threadId: "t1",
        role: "collector",
        task: "Check data",
        state: "error",
        paused: "capacity",
        detail: "",
        observedAt: 0,
        execution: null,
      },
    ],
  };
  const slot = renderSlot(
    { component: panel.experimental_sidebar! },
    { subPath: "run" },
    {
      experimental_rpcContract: contract,
      rpc: {
        run: () => run,
        list: () => [run],
        steer: () => "sent",
        stop: () => "stopping",
      },
    },
  );
  try {
    await slot.findByText("Steer a thread");
    fireEvent.change(slot.getByLabelText("Thread to steer"), {
      target: { value: "worker" },
    });
    expect(slot.getByText(/Paused · capacity limit/)).toBeTruthy();
    fireEvent.click(slot.getByText("Stop"));
    await slot.findByText(/BB is still stopping the thread/);
    expect(slot.inspection.rpcCalls).toContainEqual(
      expect.objectContaining({
        method: "stop",
        input: { runId: "run", memberId: "worker" },
      }),
    );
    fireEvent.click(slot.getByText("Check primary sources"));
    fireEvent.click(slot.getByText("Send direction"));
    await slot.findByText("Direction sent.");
    expect(slot.inspection.rpcCalls).toContainEqual(
      expect.objectContaining({
        method: "steer",
        input: {
          runId: "run",
          memberId: "worker",
          message: "Check primary sources.",
        },
      }),
    );
    fireEvent.click(slot.getByText("Source library"));
    expect(JSON.stringify(slot.inspection.navigateCalls)).toContain(
      "run/sources",
    );
  } finally {
    slot.lifecycle.unmount();
  }
});

const at = "2026-01-01T00:00:00Z";
const board: Board = {
  id: "run",
  title: "Poster history",
  status: "open",
  paused: false,
  maxCollectors: 2,
  team: { lead: null, worker: null, reviewer: null },
  members: [
    { id: "lead", threadId: "t0", role: "lead", task: "Lead", state: "active", detail: "", observedAt: 0, execution: null },
    {
      id: "w1",
      threadId: "t1",
      role: "collector",
      task: "Worker 1",
      state: "active",
      detail: "",
      observedAt: 0,
      execution: { providerId: "codex", model: "gpt-6.2-astra", reasoningLevel: "high" },
    },
  ],
  tickets: [
    {
      id: "T-1",
      title: "Swiss poster archives",
      description: "Find museum records.",
      status: "doing",
      parentId: null,
      memberId: "w1",
      createdAt: at,
      updatedAt: at,
      result: null,
      review: "",
      nudged: false,
      events: [
        { at, kind: "created", text: "Created · Swiss poster archives", memberId: "lead" },
        { at, kind: "claimed", text: "Claimed by Worker 1", memberId: "w1" },
      ],
    },
    {
      id: "T-2",
      title: "Typography",
      description: "Typefaces used.",
      status: "todo",
      parentId: null,
      memberId: null,
      createdAt: at,
      updatedAt: at,
      result: null,
      review: "",
      nudged: false,
      events: [],
    },
  ],
  browsing: [
    {
      id: "B-1",
      kind: "read",
      memberId: "w1",
      ticketId: "T-1",
      target: "https://www.museum-gestaltung.ch/en/",
      url: "https://www.museum-gestaltung.ch/en/",
      title: "",
      status: "running",
      startedAt: at,
      finishedAt: null,
      offset: 0,
      chars: 0,
      total: 0,
      links: 0,
      images: 0,
      screenshot: null,
      sourceId: null,
      results: [],
      error: "",
    },
  ],
  reviews: [],
  sources: [],
};

it("renders the live board in lead messages and Stagehand activity in worker threads", async () => {
  const app = await loadPluginApp(() => import("../app"));
  const directive = (id: string) =>
    app.messageDirectives.find((d) => d.id === id)!;
  const message = { id: "m", threadId: "t0", turnId: "u", projectId: "p" };
  const rpc = { board: () => board, membership: () => "run" };
  const options = { experimental_rpcContract: contract, rpc };
  const boardSlot = renderSlot(
    directive("research-board"),
    { attributes: { run: "run" }, source: "", message, openWorkspaceFile: null },
    options,
  );
  try {
    await boardSlot.findByText("Swiss poster archives");
    expect(boardSlot.getByLabelText("Kanban board")).toBeTruthy();
    expect(boardSlot.getAllByText(/Reading museum-gestaltung.ch/).length).toBeGreaterThan(0);
  } finally {
    boardSlot.lifecycle.unmount();
  }
  const browse = renderSlot(
    directive("stagehand"),
    {
      attributes: { browse: "B-1" },
      source: "",
      message: { ...message, threadId: "t1" },
      openWorkspaceFile: null,
    },
    options,
  );
  try {
    await browse.findByText(/Launching an isolated browser/);
  } finally {
    browse.lifecycle.unmount();
  }
  const header = renderSlot(
    app.threadHeaderRows.find((r) => r.id === "research-board")!,
    { threadId: "t1", projectId: "p", environment: null },
    options,
  );
  try {
    await header.findByText("T-1");
    expect(header.getByText(/Stagehand · Reading museum-gestaltung.ch/)).toBeTruthy();
  } finally {
    header.lifecycle.unmount();
  }
});

it("lets the researcher choose the lead and switch workers and reviewer to explicit models", async () => {
  const app = await loadPluginApp(() => import("../app"));
  const codex = { providerId: "codex", model: "gpt-6.2-astra", reasoningLevel: "high" };
  const slot = renderSlot(
    { component: app.navPanels[0].component },
    { subPath: "new" },
    {
      experimental_rpcContract: contract,
      rpc: {
        list: () => [],
        projects: () => [{ id: "p", name: "Personal" }],
        execution_defaults: () => codex,
        reviewer_preview: () => ({
          execution: { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "xhigh" },
          lab: "Anthropic",
          leadLab: "OpenAI",
          note: "Anthropic reviews research led by OpenAI.",
        }),
      },
    },
  );
  try {
    await slot.findByText("Anthropic reviews research led by OpenAI.");
    const same = slot.getByLabelText("Same as lead") as HTMLInputElement;
    const auto = slot.getByLabelText(/Automatic: strongest model/) as HTMLInputElement;
    expect(same.disabled).toBe(false);
    fireEvent.click(same);
    expect(same.checked).toBe(false);
    fireEvent.click(auto);
    expect(auto.checked).toBe(false);
    expect(slot.queryByText(/BB default/)).toBeNull();
  } finally {
    slot.lifecycle.unmount();
  }
});
