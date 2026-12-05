// @vitest-environment jsdom
import { expect, it } from "vitest";
import { fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { contract, type Run } from "../contract";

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
    members: [
      {
        id: "lead",
        threadId: "t0",
        role: "lead",
        task: "Coordinate",
        state: "active",
        detail: "",
        observedAt: 0,
      },
      {
        id: "worker",
        threadId: "t1",
        role: "collector",
        task: "Check data",
        state: "active",
        detail: "",
        observedAt: 0,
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
      },
    },
  );
  try {
    await slot.findByText("Steer a thread");
    fireEvent.change(slot.getByLabelText("Thread to steer"), {
      target: { value: "worker" },
    });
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
