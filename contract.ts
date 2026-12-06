import { z } from "zod";

export const brief = z.string().trim().min(1).max(4000);
const id = z.string().min(1).max(128);
export const execution = z.object({
  providerId: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(160),
  reasoningLevel: z.string().trim().min(1).max(32),
  serviceTier: z.string().trim().max(32).optional(),
});
export type Execution = z.infer<typeof execution>;
// null lead/worker → BB's project default (workers inherit the lead's choice).
// null reviewer → automatic: the strongest available model from another lab.
export const team = z.object({
  lead: execution.nullable(),
  worker: execution.nullable(),
  reviewer: execution.nullable(),
});
export type Team = z.infer<typeof team>;
export const role = z.enum(["lead", "collector", "reviewer"]);
export const member = z.object({
  id,
  threadId: id.nullable(),
  role,
  providerId: z.string().optional(),
  execution: execution.nullable().default(null),
  task: brief,
  state: z.string(),
  paused: z.enum(["manual", "capacity"]).optional(),
  resumedAt: z.number().optional(),
  detail: z.string(),
  observedAt: z.number(),
});
export const noteInput = z.object({
  sourceId: id,
  summary: z.string().trim().min(1).max(2400),
  limitation: z.string().trim().max(800),
  tags: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/)).max(8),
});
const note = noteInput
  .omit({ sourceId: true })
  .extend({ memberId: id, at: z.string() });
export const imageCandidate = z.object({
  url: z.string().url().max(4096),
  description: z.string().max(600),
});
export const saveImageInput = z.object({
  sourceId: id,
  url: imageCandidate.shape.url,
  caption: z.string().trim().min(1).max(600),
  credit: z.string().trim().max(400).default(""),
  rights: z.string().trim().max(400).default(""),
});
export const savedImage = saveImageInput.omit({ sourceId: true }).extend({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  format: z.enum(["jpg", "png", "webp", "gif"]),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  capturedAt: z.string(),
});
export type SavedImage = z.infer<typeof savedImage>;
export type ImageCandidate = z.infer<typeof imageCandidate>;
const source = z.object({
  id,
  url: z.string(),
  title: z.string(),
  excerpt: z.string(),
  capturedAt: z.string(),
  memberId: id,
  notes: z.array(note),
  images: z.array(savedImage).optional(),
});
export const reportInput = z.object({
  overview: z.string().trim().min(1).max(3200),
  findings: z
    .array(
      z.object({
        claim: z.string().trim().min(1).max(1600),
        sourceIds: z.array(id).min(1).max(12),
      }),
    )
    .min(1)
    .max(32),
  gaps: z.array(z.string().trim().min(1).max(800)).max(20),
});
export const ticketStatus = z.enum([
  "todo",
  "doing",
  "review",
  "done",
  "cancelled",
]);
export type TicketStatus = z.infer<typeof ticketStatus>;
export const ticketEvent = z.object({
  at: z.string(),
  kind: z.enum([
    "created",
    "claimed",
    "search",
    "read",
    "note",
    "image",
    "submitted",
    "accepted",
    "rework",
    "follow-up",
    "cancelled",
    "released",
    "nudged",
  ]),
  text: z.string(),
  memberId: id.nullable(),
  browseId: id.optional(),
});
export const ticketDraft = z.object({
  title: z.string().trim().min(1).max(160),
  description: brief,
});
export const ticket = ticketDraft.extend({
  id,
  status: ticketStatus,
  parentId: id.nullable(),
  memberId: id.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  result: z
    .object({
      summary: z.string(),
      sourceIds: z.array(id),
      openQuestions: z.array(z.string()).default([]),
    })
    .nullable(),
  review: z.string(),
  nudged: z.boolean().default(false),
  events: z.array(ticketEvent),
});
export type Ticket = z.infer<typeof ticket>;
export type TicketEvent = z.infer<typeof ticketEvent>;
// One Stagehand browser session (a search or a page read), kept so the
// board, headers and in-chat cards can show what the browser is doing.
export const browse = z.object({
  id,
  kind: z.enum(["search", "read"]),
  memberId: id,
  ticketId: id.nullable(),
  target: z.string(),
  url: z.string().nullable(),
  title: z.string(),
  status: z.enum(["running", "done", "failed"]),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  offset: z.number(),
  chars: z.number(),
  total: z.number(),
  links: z.number(),
  images: z.number(),
  screenshot: z.string().nullable(),
  sourceId: id.nullable(),
  results: z.array(z.object({ title: z.string(), url: z.string() })),
  error: z.string(),
});
export type Browse = z.infer<typeof browse>;
export const reviewIssue = z.object({
  severity: z.enum(["critical", "major", "minor"]),
  text: z.string().trim().min(1).max(1200),
  sourceIds: z.array(id).max(12).default([]),
});
export const reviewVerdict = z.object({
  verdict: z.enum(["approve", "revise"]),
  summary: z.string().trim().min(1).max(3200),
  issues: z.array(reviewIssue).max(24),
});
export const review = z.object({
  round: z.number().int().positive(),
  memberId: id.nullable(),
  requestedAt: z.string(),
  completedAt: z.string().nullable(),
  execution: execution.nullable(),
  lab: z.string(),
  leadLab: z.string(),
  note: z.string(),
  verdict: reviewVerdict.shape.verdict.nullable(),
  summary: z.string(),
  issues: z.array(reviewIssue),
});
export type Review = z.infer<typeof review>;
export const MAX_REVIEW_ROUNDS = 3;
export const summary = z.object({
  id,
  title: z.string(),
  projectId: id,
  createdAt: z.string(),
  updatedAt: z.string(),
  status: z.enum(["open", "review", "published"]),
  sourceCount: z.number(),
  collectorCount: z.number(),
  // Researcher-requested pause: no automatic worker dispatch until resumed.
  paused: z.boolean().default(false),
});
export const runSchema = summary.extend({
  brief,
  vault: z.string(),
  maxCollectors: z.number(),
  members: z.array(member),
  sources: z.array(source),
  log: z.array(z.object({ at: z.string(), text: z.string() })),
  report: reportInput.nullable(),
  exportError: z.string().nullable(),
  team: team.default({ lead: null, worker: null, reviewer: null }),
  tickets: z.array(ticket).default([]),
  browsing: z.array(browse).default([]),
  draft: reportInput.nullable().default(null),
  reviews: z.array(review).default([]),
});
export type Run = z.infer<typeof runSchema>;
export type Member = Run["members"][number];
export type Source = Run["sources"][number];
// Raw Markdown pages often have an empty browser title. Keep stored paths
// stable and use the document heading for citations and search.
export function sourceTitle(source: Pick<Source, "title" | "url" | "excerpt">) {
  const url = new URL(source.url);
  if (source.title && source.title !== url.hostname) return source.title;
  const heading = source.excerpt.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return (
    heading || url.pathname.split("/").filter(Boolean).pop() || url.hostname
  );
}
export const startInput = z.object({
  projectId: id,
  brief,
  maxCollectors: z.number().int().min(1).max(12),
  team: team.optional(),
});
// Live board projection: everything the Kanban views need without the
// (potentially large) source excerpts and notes.
export const boardSchema = z.object({
  id,
  title: z.string(),
  status: summary.shape.status,
  paused: summary.shape.paused,
  maxCollectors: z.number(),
  team,
  members: z.array(member),
  tickets: z.array(ticket),
  browsing: z.array(browse),
  reviews: z.array(review),
  sources: z.array(
    z.object({ id, title: z.string(), url: z.string(), memberId: id }),
  ),
});
export type Board = z.infer<typeof boardSchema>;
export function toBoard(run: Run): Board {
  return {
    id: run.id,
    title: run.title,
    status: run.status,
    paused: run.paused,
    maxCollectors: run.maxCollectors,
    team: run.team,
    members: run.members,
    tickets: run.tickets,
    browsing: run.browsing.slice(-40),
    reviews: run.reviews,
    sources: run.sources.map((s) => ({
      id: s.id,
      title: sourceTitle(s),
      url: s.url,
      memberId: s.memberId,
    })),
  };
}

// Which AI lab trained a model. Model names are checked first because some
// harnesses (Pi, ACP agents) can route to several vendors.
const LABS: [RegExp, string][] = [
  [/claude|opus|sonnet|haiku|fable|anthropic/, "Anthropic"],
  [/(^|[/:])(gpt|o\d|chatgpt|codex)|openai/, "OpenAI"],
  [/gemini|gemma|google/, "Google"],
  [/grok|xai/, "xAI"],
  [/llama|meta-/, "Meta"],
  [/mistral|codestral|devstral|magistral/, "Mistral"],
  [/deepseek/, "DeepSeek"],
  [/qwen|alibaba/, "Alibaba"],
  [/kimi|moonshot/, "Moonshot"],
  [/glm|zhipu|z-ai/, "Zhipu"],
];
const PROVIDER_LABS: Record<string, string> = {
  "claude-code": "Anthropic",
  codex: "OpenAI",
  "acp-grok": "xAI",
  grok: "xAI",
  gemini: "Google",
  "acp-gemini": "Google",
};
export function labOf(providerId: string, model = "") {
  const m = model.toLowerCase();
  for (const [pattern, lab] of LABS) if (pattern.test(m)) return lab;
  return PROVIDER_LABS[providerId] ?? "Unknown";
}
export function memberLabel(
  members: Pick<Member, "id" | "role">[],
  member: Pick<Member, "id" | "role">,
) {
  if (member.role === "lead") return "Lead";
  if (member.role === "reviewer") return "Final reviewer";
  return (
    "Worker " +
    (members.filter((m) => m.role === "collector").findIndex((m) => m.id === member.id) + 1)
  );
}
export function memberStatus(m: Member) {
  if (m.state === "archived" || m.state === "deleted") return m.state;
  if (m.paused === "capacity") return "Paused · capacity limit";
  return m.paused === "manual" ? "Paused by researcher" : m.state;
}
// Capacity pauses record the provider's reset time in the member detail.
export function resetOf(detail: string): number | null {
  const iso = detail.match(/Resets (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/)?.[1];
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) ? at : null;
}
export const WORKING = ["pending", "starting", "active", "stopping", "launching"];
// Nobody working for this long while work remains means the run stalled.
// Shorter gaps are normal hand-offs (a worker settles, BB wakes the lead).
export const STALL_GRACE_MS = 90_000;
export type Health = {
  state: "running" | "limited" | "paused" | "stalled" | "done";
  text: string;
  resetsAt: number | null;
};
export function healthOf(
  board: Pick<Board, "status" | "paused" | "members">,
  now = Date.now(),
): Health {
  if (board.status === "published")
    return { state: "done", text: "Published", resetsAt: null };
  const live = board.members.filter(
    (m) => m.state !== "archived" && m.state !== "deleted",
  );
  const limited = live.filter((m) => m.paused === "capacity");
  const resets = limited.map((m) => resetOf(m.detail)).filter((t) => t !== null);
  const resetsAt = resets.length ? Math.max(...resets) : null;
  if (board.paused)
    return { state: "paused", text: "Paused by researcher", resetsAt };
  const working = live.filter((m) => !m.paused && WORKING.includes(m.state));
  if (!working.length) {
    if (limited.length)
      return { state: "stalled", text: "Stalled · provider limit reached", resetsAt };
    const last = Math.max(0, ...board.members.map((m) => m.observedAt));
    if (now - last >= STALL_GRACE_MS)
      return {
        state: "stalled",
        text: live.some((m) => m.paused) ? "Stalled · threads paused" : "Stalled · no thread is working",
        resetsAt,
      };
  }
  if (limited.length)
    return {
      state: "limited",
      text: limited.length + " paused · provider limit",
      resetsAt,
    };
  return { state: "running", text: "Running", resetsAt: null };
}
// Subscription usage of a provider account, as reported by BB.
export const usageWindow = z.object({
  label: z.string(),
  usedPercent: z.number(),
  resetsAt: z.string().nullable(),
});
export const providerUsage = z.object({
  providerId: z.string(),
  status: z.enum(["ok", "error"]),
  planLabel: z.string().nullable(),
  message: z.string(),
  windows: z.array(usageWindow),
});
export type ProviderUsage = z.infer<typeof providerUsage>;
export const COLUMNS: { id: TicketStatus; title: string }[] = [
  { id: "todo", title: "Backlog" },
  { id: "doing", title: "In progress" },
  { id: "review", title: "Review" },
  { id: "done", title: "Done" },
];
const target = z.object({ runId: id, memberId: id });
export const contract = {
  list: {
    experimental_description: "List research investigations.",
    input: z.null(),
    output: z.array(summary),
    tags: () => ["runs"],
  },
  projects: {
    experimental_description: "List available BB projects.",
    input: z.null(),
    output: z.array(z.object({ id, name: z.string() })),
  },
  run: {
    experimental_description: "Inspect a research investigation.",
    input: z.object({ id }),
    output: runSchema.nullable(),
    tags: (p: { id: string }) => ["run-" + p.id],
  },
  discover_images: {
    experimental_description:
      "Find image candidates on a captured source page.",
    input: z.object({ runId: id, sourceId: id }),
    output: z.array(imageCandidate),
  },
  save_image: {
    experimental_description:
      "Save a discovered image with its caption and attribution to the investigation.",
    input: saveImageInput.extend({ runId: id }),
    output: savedImage,
  },
  membership: {
    experimental_description: "Find the investigation for a BB thread.",
    input: z.object({ threadId: id }),
    output: id.nullable(),
    tags: () => ["members"],
  },
  start: {
    experimental_description:
      "Start an investigation with a dedicated BB research lead.",
    input: startInput,
    output: id,
  },
  board: {
    experimental_description: "Read the live Kanban board of an investigation.",
    input: z.object({ id }),
    output: boardSchema.nullable(),
    tags: (p: { id: string }) => ["run-" + p.id],
  },
  execution_defaults: {
    experimental_description:
      "Read BB's default provider, model and effort for a project.",
    input: z.object({ projectId: id }),
    output: execution.nullable(),
  },
  reviewer_preview: {
    experimental_description:
      "Preview the automatic cross-lab final reviewer for a lead selection.",
    input: z.object({ projectId: id, lead: execution.nullable() }),
    output: z.object({
      execution: execution.nullable(),
      lab: z.string(),
      leadLab: z.string(),
      note: z.string(),
    }),
  },
  configure: {
    experimental_description:
      "Change the provider, model and effort used for future threads.",
    input: z.object({ runId: id, team }),
    output: team,
  },
  assign: {
    experimental_description: "Add a ticket to the investigation's board.",
    input: z.object({ runId: id, task: brief }),
    output: id,
  },
  steer: {
    experimental_description: "Send a direction to an investigation member.",
    input: target.extend({ message: brief }),
    output: z.string(),
  },
  retry: {
    experimental_description: "Retry a failed thread launch.",
    input: target,
    output: id,
  },
  stop: {
    experimental_description: "Stop the selected research thread.",
    input: target,
    output: z.string(),
  },
  pause: {
    experimental_description:
      "Pause an investigation: stop its threads and hold the backlog.",
    input: z.object({ runId: id }),
    output: z.string(),
  },
  resume: {
    experimental_description:
      "Resume a paused or stalled investigation: unpause its threads, prompt the lead, and dispatch workers.",
    input: z.object({ runId: id }),
    output: z.string(),
  },
  usage: {
    experimental_description:
      "Read subscription usage windows of the providers on this BB server.",
    input: z.null(),
    output: z.object({
      checkedAt: z.number(),
      providers: z.array(providerUsage),
    }),
    tags: () => ["usage"],
  },
  export: {
    experimental_description: "Regenerate the investigation vault.",
    input: z.object({ runId: id }),
    output: z.string(),
  },
};
