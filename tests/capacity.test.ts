import { expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { capacityFailure, capacityText, readCapacity } from "../capacity";

const now = Date.now();
const limits = {
  kind: "subscription-window" as const,
  providerId: "claude-code",
  status: "blocked" as const,
  reachedReason: "five_hour",
  overageReason: "out_of_credits",
  overageStatus: "rejected" as const,
  windows: [{
    status: "blocked" as const, label: "Five-hour limit",
    providerKey: "five_hour", resetsAtMs: now + 3600_000,
  }],
};
const snapshot = {
  type: "provider/rateLimits/updated", seq: 1, data: { rateLimits: limits },
};
const failure = {
  seq: 2, createdAt: now, type: "provider/error",
  data: { message: "Provider error", errorInfo: { category: "rate-limit", httpStatusCode: 429 } },
};
async function recover(snapshots: unknown[], recent: unknown[]) {
  const { bb, harness } = createFakePluginHost({ pluginId: "research" });
  harness.sdk.stub("threads.events.list", async ({ types }: { types: string[] }) =>
    types.includes("provider/rateLimits/updated") ? snapshots : recent);
  try {
    return await readCapacity(bb, "research-thread");
  } finally {
    await harness.lifecycle.dispose();
  }
}

it("uses the provider's overall capacity and includes the blocked window's reset", () => {
  const result = capacityFailure({ rateLimits: limits });
  expect(result).toContain("Five-hour limit");
  expect(result).toContain(new Date(now + 3600_000).toISOString());
  expect(capacityFailure({ rateLimits: { ...limits, status: "allowed", overageStatus: "allowed" } })).toBeNull();
  expect(capacityFailure({ rateLimits: { ...limits, status: "warning" } })).toBeNull();
});

it("recognizes provider notices without treating a research finding as an error", () => {
  const notice = "You've hit your 5-hour limit · resets 12:50pm (Europe/Zurich)";
  expect(capacityText(notice)).toBe(notice);
  expect(capacityText("The provider's five-hour usage limit is a possible concern.")).toBeNull();
  expect(capacityText("Rate limits for each service are listed in the report.")).toBeNull();
});

it("recovers a blocked five-hour window even after BB started another turn", async () => {
  await expect(recover([snapshot], [{ seq: 5, type: "turn/started" }, failure]))
    .resolves.toContain("Five-hour limit");
  await expect(recover([], [failure])).resolves.toContain("rate limit");
});

it("reads the provider failure behind the host's generic errors from the same turn", async () => {
  await expect(recover([], [
    { seq: 5, type: "system/error", data: { message: "Turn failed" } },
    { seq: 4, type: "client/turn/rejected", data: { reason: "unknown", message: "Provider error" } },
    failure, { seq: 1, type: "turn/started" },
  ])).resolves.toContain("rate limit");
});

it("allows the provider to retry a transient error while the account is only at its warning threshold", async () => {
  const warning = { ...snapshot, data: { rateLimits: { ...limits, status: "warning" } } };
  const disconnect = {
    ...failure, data: { message: "Connection failed", errorInfo: { category: "connection-failed" }, willRetry: true },
  };
  await expect(recover([warning], [disconnect])).resolves.toBeNull();
  await expect(recover([warning], [{ ...failure, data: { ...failure.data, willRetry: true } }]))
    .resolves.toBeNull();
});

it("ignores old failures after a successful turn, a reset, or a newer allowed snapshot", async () => {
  await expect(recover([snapshot], [
    { seq: 6, type: "turn/started" },
    { seq: 5, type: "turn/completed", data: { status: "completed" } }, failure,
  ])).resolves.toBeNull();
  const expired = {
    ...limits, windows: [{ ...limits.windows[0], resetsAtMs: now - 1000 }],
  };
  await expect(recover([{ ...snapshot, data: { rateLimits: expired } }], [
    { ...failure, createdAt: now - 2000 },
  ])).resolves.toBeNull();
  await expect(recover([{ ...snapshot, seq: 3, data: { rateLimits: { ...limits, status: "allowed" } } }], [failure]))
    .resolves.toBeNull();
});
