import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { memberLabel } from "./contract";
import type {
  Browse,
  Member,
  Run,
  Ticket,
  TicketEvent,
  ticketDraft,
} from "./contract";
import { record } from "./store";

const MAX_EVENTS = 80;
const MAX_BROWSING = 200;
const now = () => new Date().toISOString();
export const directive = (name: string, attrs: Record<string, string>) =>
  "::" +
  name +
  "{" +
  Object.entries(attrs)
    .map(([k, v]) => k + '="' + v.replace(/["\\\n]/g, "") + '"')
    .join(" ") +
  "}";
export const boardDirective = (run: Run) =>
  directive("research-board", { run: run.id });
export const ticketDirective = (run: Run, t: Ticket) =>
  directive("research-ticket", { run: run.id, ticket: t.id });

export function ticketById(run: Run, id: string) {
  const t = run.tickets.find((t) => t.id === id.trim().toUpperCase());
  if (!t) throw new Error("Unknown ticket " + id + ". Check research_status.");
  return t;
}
export const heldBy = (run: Run, memberId: string) =>
  run.tickets.find((t) => t.status === "doing" && t.memberId === memberId) ??
  null;
export const openTickets = (run: Run) =>
  run.tickets.filter((t) => ["todo", "doing", "review"].includes(t.status));

export function event(
  run: Run,
  t: Ticket,
  kind: TicketEvent["kind"],
  text: string,
  memberId: string | null,
  browseId?: string,
) {
  const at = now();
  t.events.push({
    at,
    kind,
    text: text.slice(0, 600),
    memberId,
    ...(browseId ? { browseId } : {}),
  });
  if (t.events.length > MAX_EVENTS) t.events.splice(1, t.events.length - MAX_EVENTS);
  t.updatedAt = at;
  record(run, t.id + " · " + text.slice(0, 200));
}

export function createTickets(
  run: Run,
  drafts: z.infer<typeof ticketDraft>[],
  parentId: string | null,
  by: string | null,
) {
  if (parentId) ticketById(run, parentId);
  let n = Math.max(0, ...run.tickets.map((t) => Number(t.id.slice(2)) || 0));
  return drafts.map((d) => {
    const at = now();
    const t: Ticket = {
      id: "T-" + ++n,
      title: d.title,
      description: d.description,
      status: "todo",
      parentId,
      memberId: null,
      createdAt: at,
      updatedAt: at,
      result: null,
      review: "",
      nudged: false,
      events: [],
    };
    run.tickets.push(t);
    event(
      run,
      t,
      "created",
      (parentId ? "Follow-up of " + parentId + " · " : "Created · ") + d.title,
      by,
    );
    return t;
  });
}

// Pull model: a worker takes the oldest backlog ticket, preferring work it
// already started before a rework request.
export function claim(run: Run, member: Member) {
  const held = heldBy(run, member.id);
  if (held) return held;
  const todo = run.tickets.filter((t) => t.status === "todo");
  const t = todo.find((t) => t.memberId === member.id) ?? todo[0];
  if (!t) return null;
  t.status = "doing";
  t.memberId = member.id;
  t.nudged = false;
  event(run, t, "claimed", "Claimed by " + workerName(run, member), member.id);
  return t;
}

export function submit(
  run: Run,
  member: Member,
  input: {
    ticketId: string;
    summary: string;
    sourceIds: string[];
    openQuestions: string[];
  },
  auto = false,
) {
  const t = ticketById(run, input.ticketId);
  if (t.status !== "doing" || t.memberId !== member.id)
    throw new Error(
      t.id + " is " + t.status + ". Only its current worker can submit it.",
    );
  const known = new Set(run.sources.map((s) => s.id));
  const missing = input.sourceIds.filter((id) => !known.has(id));
  if (missing.length)
    throw new Error("Unknown source IDs: " + missing.join(", "));
  t.status = "review";
  t.result = {
    summary: input.summary,
    sourceIds: input.sourceIds,
    openQuestions: input.openQuestions,
  };
  event(
    run,
    t,
    "submitted",
    (auto ? "Auto-submitted from the worker's final reply" : "Ready for review") +
      " · " +
      input.sourceIds.length +
      " sources",
    member.id,
  );
  return t;
}

export function review(
  run: Run,
  lead: Member,
  input: {
    ticketId: string;
    decision: "accept" | "rework" | "follow_up";
    note: string;
    followUps: z.infer<typeof ticketDraft>[];
  },
) {
  const t = ticketById(run, input.ticketId);
  if (t.status !== "review")
    throw new Error(t.id + " is " + t.status + ", not awaiting review.");
  t.review = input.note;
  if (input.decision === "rework") {
    t.status = "todo";
    t.nudged = false;
    event(run, t, "rework", "Sent back · " + input.note, lead.id);
    return { ticket: t, created: [] as Ticket[] };
  }
  if (input.decision === "follow_up" && !input.followUps.length)
    throw new Error("Describe at least one follow-up ticket.");
  t.status = "done";
  const created =
    input.decision === "follow_up"
      ? createTickets(run, input.followUps, t.id, lead.id)
      : [];
  event(
    run,
    t,
    input.decision === "accept" ? "accepted" : "follow-up",
    (input.decision === "accept"
      ? "Accepted"
      : "Done with follow-ups " + created.map((c) => c.id).join(", ")) +
      (input.note ? " · " + input.note : ""),
    lead.id,
  );
  return { ticket: t, created };
}

export function cancel(run: Run, lead: Member, ticketId: string, reason: string) {
  const t = ticketById(run, ticketId);
  if (!["todo", "doing", "review"].includes(t.status))
    throw new Error(t.id + " is already " + t.status + ".");
  t.status = "cancelled";
  event(run, t, "cancelled", "Cancelled · " + reason, lead.id);
  return t;
}

// Return a worker's ticket to the backlog (its thread failed or vanished).
export function release(run: Run, memberId: string, reason: string) {
  const t = heldBy(run, memberId);
  if (!t) return null;
  t.status = "todo";
  event(run, t, "released", "Back to backlog · " + reason, null);
  return t;
}

export const workerName = (run: Run, member: Member) =>
  memberLabel(run.members, member);

export function beginBrowse(
  run: Run,
  member: Member,
  kind: Browse["kind"],
  target: string,
  offset = 0,
) {
  const ticket = heldBy(run, member.id);
  const b: Browse = {
    id: "B-" + randomUUID().slice(0, 10),
    kind,
    memberId: member.id,
    ticketId: ticket?.id ?? null,
    target: target.slice(0, 2048),
    url: kind === "read" ? target.slice(0, 2048) : null,
    title: "",
    status: "running",
    startedAt: now(),
    finishedAt: null,
    offset,
    chars: 0,
    total: 0,
    links: 0,
    images: 0,
    screenshot: null,
    sourceId: null,
    results: [],
    error: "",
  };
  run.browsing.push(b);
  const dropped = run.browsing.splice(
    0,
    Math.max(0, run.browsing.length - MAX_BROWSING),
  );
  if (ticket)
    event(
      run,
      ticket,
      kind,
      (kind === "search" ? "Searching · " : "Stagehand reading · ") + target,
      member.id,
      b.id,
    );
  else
    record(
      run,
      workerName(run, member) +
        (kind === "search" ? " searched · " : " reading · ") +
        target,
    );
  return { browse: b, dropped };
}

export function finishBrowse(
  run: Run,
  id: string,
  patch: Partial<Browse>,
) {
  const b = run.browsing.find((b) => b.id === id);
  if (!b) return null;
  Object.assign(b, patch, { finishedAt: now() });
  return b;
}
