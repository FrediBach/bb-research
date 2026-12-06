import type { BbPluginApi, PluginTurnFailedEvent } from "@get-bb/plugin-sdk";

type FailureFacts = Partial<Pick<PluginTurnFailedEvent, "errorInfo" | "rateLimits">>;
type Limits = PluginTurnFailedEvent["rateLimits"];

function blockedWindow(limits: Limits | undefined, now: number) {
  if (limits?.status !== "blocked") return null;
  const windows = limits.windows.filter((w) => w.status === "blocked");
  const current = windows.filter((w) => w.resetsAtMs === null || w.resetsAtMs > now);
  if (windows.length && !current.length) return null;
  const labels = current.map((w) => w.label).filter(Boolean);
  const reset = Math.max(0, ...current.map((w) => w.resetsAtMs ?? 0));
  const reason = labels.join(", ") || "Provider capacity limit";
  return reason + " reached." + (reset ? " Resets " + new Date(reset).toISOString() + "." : "");
}

export function capacityFailure({ errorInfo, rateLimits }: FailureFacts): string | null {
  const window = blockedWindow(rateLimits, Date.now());
  if (window) return window;
  if (errorInfo?.httpStatusCode === 429 || errorInfo?.category === "rate-limit")
    return "Provider rate limit reached.";
  if (errorInfo?.category === "budget-exceeded") return "Provider budget exhausted.";
  if (errorInfo?.category === "overloaded") return "Provider is at capacity.";
  return null;
}

// Some providers deliver their limit notice as the entire assistant reply.
// Match the start of a provider notice so ordinary research prose stays usable.
const notices = [
  /^you(?:['’]ve| have)? (?:hit|reached|exceeded) your (?:(?:\d+[- ](?:hour|day)|usage|session|weekly|monthly|subscription|rate|plan) )?limit\b/i,
  /^(?:usage limit|rate limit|quota|budget) (?:exceeded|reached|exhausted)\b/i,
  /^(?:provider|model) (?:is (?:currently )?at capacity|is overloaded)\b/i,
  /^(?:http\s*)?429\s*[:·-]?\s*too many requests\b/i,
];
export function capacityText(text: string): string | null {
  const message = text.trim();
  if (!message || message.length > 1000) return null;
  const body = message.replace(/^(?:(?:api |provider )?error\s*:\s*)/i, "");
  return notices.some((notice) => notice.test(body)) ? message : null;
}

export async function readCapacity(
  bb: BbPluginApi,
  threadId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  // Providers can report the window only once, even across hundreds of failed
  // turns. Read it separately from the bounded tail of the current turn.
  const [snapshots, recent] = await Promise.all([
    bb.sdk.threads.events.list({
      threadId, signal, types: ["provider/rateLimits/updated"], order: "desc", limit: "1",
    }),
    bb.sdk.threads.events.list({
      threadId, signal, order: "desc", limit: "8",
      types: ["provider/error", "client/turn/rejected", "system/error", "turn/completed", "turn/started"],
    }),
  ]);
  const snapshot = snapshots[0];
  const limits = snapshot?.type === "provider/rateLimits/updated" ? snapshot.data.rateLimits : null;
  const latestEnd = recent.find((row) => row.type === "turn/completed");
  const completedSinceSnapshot = latestEnd?.type === "turn/completed" &&
    latestEnd.data.status === "completed" && latestEnd.seq > (snapshot?.seq ?? 0);
  const window = completedSinceSnapshot ? null : blockedWindow(limits, Date.now());
  for (const row of recent) {
    // Ignore failures from before a successful or intentionally stopped turn.
    if (row.type === "turn/completed" && row.data.status !== "failed") break;
    if (snapshot && row.seq < snapshot.seq) break;
    if (row.type === "turn/started") break;
    // Avoid reinterpreting a historical failure after its window has reset.
    if (limits?.status === "blocked" && !window &&
      limits.windows.some((w) => w.status === "blocked" && w.resetsAtMs !== null && row.createdAt < w.resetsAtMs))
      break;
    if (row.type === "provider/error") {
      if (row.data.willRetry) continue;
      const failure = capacityFailure({ errorInfo: row.data.errorInfo });
      const reason = capacityText(row.data.detail ?? row.data.message) || failure;
      if (reason) return window || reason;
    }
    if (row.type === "client/turn/rejected" || row.type === "system/error") {
      const code = row.type === "client/turn/rejected" ? row.data.reason : row.data.code;
      const typed = /^(?:provider[-_])?(?:rate[-_]?limit(?:ed|_exceeded)?|usage_limit_reached|insufficient_quota)$/i.test(code ?? "");
      const detail = row.type === "system/error" ? row.data.detail : undefined;
      const reason = capacityText(detail ?? "") || capacityText(row.data.message);
      if (reason || typed) return window || reason || "Provider rate limit reached.";
    }
    if (row.type === "turn/completed") {
      const reason = capacityText(row.data.error?.message ?? "");
      if (reason) return window || reason;
    }
  }
  return window;
}
