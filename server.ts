import { randomUUID } from "node:crypto";
import type {
  BbPluginApi,
  PluginAgentToolContext,
  PluginAgentToolResult,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  contract,
  brief,
  noteInput,
  reportInput,
  reviewVerdict,
  sourceTitle,
  startInput,
  saveImageInput,
  ticketDraft,
  toBoard,
  type Browse,
  type Member,
  type ProviderUsage,
  type Run,
  type SavedImage,
} from "./contract";
import { readPage, searchWeb } from "./browser";
import { downloadImage } from "./media";
import { record, Store } from "./store";
import { Desk, describeExecution, target } from "./orchestration";
import { capacityFailure } from "./capacity";
import {
  beginBrowse,
  boardDirective,
  cancel as cancelTicket,
  claim as claimTicket,
  createTickets,
  directive,
  event,
  finishBrowse,
  heldBy,
  openTickets,
  review as reviewTicket,
  submit as submitTicket,
  ticketDirective,
  workerName,
} from "./board";

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    vaultDirectory: {
      type: "string",
      label: "Vault directory",
      description:
        "Parent directory on the BB server. Defaults to BB Research in your home directory.",
    },
    chromePath: {
      type: "string",
      label: "Chrome executable",
      description: "Optional path to Chrome or Chromium on the BB server.",
    },
    browserbaseKey: {
      type: "string",
      secret: true,
      label: "Browserbase search API key",
      description:
        "Optional. Use Browserbase for search discovery. Page reads always use local Stagehand.",
    },
  });
  async function browserOptions() {
    const installed = (await bb.sdk.plugins.list()).plugins.find(
      (p) => p.id === bb.pluginId,
    );
    if (!installed)
      throw new Error("The BB Research installation could not be located.");
    return { ...(await settings.get()), packageRoot: installed.rootDir };
  }
  const store = new Store(bb.storage.database(), (tags) =>
    bb.rpc.experimental_invalidate(tags),
  );
  const desk = new Desk(bb, store);
  const start = async (input: z.infer<typeof startInput>) =>
    desk.start(input, (await settings.get()).vaultDirectory ?? "");
  const sourceFor = (run: Run, sourceId: string) => {
    const source = run.sources.find((s) => s.id === sourceId);
    if (!source)
      throw new Error("Choose a captured source from this investigation.");
    return source;
  };
  async function saveImage(
    runId: string,
    input: z.infer<typeof saveImageInput>,
    signal: AbortSignal,
  ) {
    const source = sourceFor(store.get(runId), input.sourceId);
    const existing = source.images?.find((img) => img.url === input.url);
    if (existing) return existing;
    if (!store.discovered(runId, source.id, input.url))
      throw new Error("Choose an image returned by a read of this source.");
    const { bytes, ...info } = await downloadImage(input.url, signal);
    signal.throwIfAborted();
    const fresh = store.get(runId),
      s = sourceFor(fresh, input.sourceId);
    const duplicate = s.images?.find(
      (img) => img.url === input.url || img.digest === info.digest,
    );
    if (duplicate) return duplicate;
    const image: SavedImage = {
      ...info,
      url: input.url,
      caption: input.caption,
      credit: input.credit,
      rights: input.rights,
      capturedAt: new Date().toISOString(),
    };
    (s.images ??= []).push(image);
    record(fresh, "Saved image · " + image.caption);
    store.save(fresh, { image, bytes });
    return image;
  }
  bb.http.route("GET", "/image", (c) => {
    const digest = c.req.query("id");
    const file =
      digest && /^[a-f0-9]{64}$/.test(digest)
        ? store.imageFile(digest)
        : undefined;
    if (!file) return c.notFound();
    return new Response(new Uint8Array(file.bytes), {
      headers: {
        "Content-Type":
          "image/" + (file.format === "jpg" ? "jpeg" : file.format),
        "Cache-Control": "private, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
  const repair = (runId: string) => {
    const run = store.get(runId);
    store.save(run, undefined, true);
    if (run.exportError) throw new Error(run.exportError);
    return run.vault;
  };
  bb.http.route("GET", "/capture", (c) => {
    const id = c.req.query("id");
    const bytes = id && /^B-[a-f0-9-]{1,40}$/.test(id) ? store.capture(id) : undefined;
    if (!bytes) return c.notFound();
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": "image/jpeg",
        "Cache-Control": "private, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
  const dispatch = (runId: string) =>
    void desk
      .dispatch(runId)
      .catch((e) => bb.log.warn("Board dispatch failed: " + String(e)));
  // Subscription usage is account-wide, so one cached read serves every
  // investigation. BB caches provider responses too; `fresh` forces a re-read
  // after a capacity event.
  const usage = {
    checkedAt: 0,
    providers: [] as ProviderUsage[],
    pending: null as Promise<{ checkedAt: number; providers: ProviderUsage[] }> | null,
  };
  const USAGE_TTL_MS = 60_000;
  function readUsage(fresh = false) {
    if (!fresh && usage.checkedAt && Date.now() - usage.checkedAt < USAGE_TTL_MS)
      return Promise.resolve({ checkedAt: usage.checkedAt, providers: usage.providers });
    usage.pending ??= (async () => {
      try {
        const raw = await bb.sdk.system.usageLimits({
          refresh: fresh,
          signal: AbortSignal.timeout(20_000),
        });
        const providers: ProviderUsage[] = [];
        for (const [providerId, entry] of Object.entries(raw)) {
          if (entry.status === "ok")
            providers.push({
              providerId,
              status: "ok",
              planLabel: entry.planLabel,
              message: "",
              windows: entry.windows.map((w) => ({
                label: w.label,
                usedPercent: Math.max(0, Math.min(100, Math.round(w.usedPercent))),
                resetsAt: w.resetsAt,
              })),
            });
          else if (entry.status === "error")
            providers.push({
              providerId,
              status: "error",
              planLabel: entry.planLabel,
              message: entry.message,
              windows: [],
            });
        }
        const changed = JSON.stringify(providers) !== JSON.stringify(usage.providers);
        usage.providers = providers;
        usage.checkedAt = Date.now();
        if (changed) bb.rpc.experimental_invalidate(["usage"]);
        return { checkedAt: usage.checkedAt, providers };
      } finally {
        usage.pending = null;
      }
    })();
    return usage.pending;
  }
  // Provider errors can arrive on every retry; force at most one fresh read
  // per window.
  let forcedAt = 0;
  const refreshUsage = () => {
    if (Date.now() - forcedAt < 15_000) return;
    forcedAt = Date.now();
    void readUsage(true).catch((e) => bb.log.warn("Usage refresh failed: " + String(e)));
  };
  const leadOf = (runId: string) => {
    const lead = store.get(runId).members.find((m) => m.role === "lead");
    if (!lead) throw new Error("Start the research lead first.");
    return lead;
  };
  bb.rpc.register(contract, {
    discover_images: async ({ runId, sourceId }, ctx) => {
      const source = sourceFor(store.get(runId), sourceId);
      const page = await readPage(
        source.url,
        await browserOptions(),
        ctx.experimental_signal,
      );
      store.rememberImages(runId, sourceId, page.images);
      return page.images;
    },
    save_image: ({ runId, ...input }, ctx) =>
      saveImage(runId, input, ctx.experimental_signal),
    list: () => store.list(),
    run: ({ id }) => store.find(id),
    board: ({ id }) => {
      const run = store.find(id);
      return run ? toBoard(run) : null;
    },
    execution_defaults: ({ projectId }) =>
      desk.defaultExecution(projectId).catch(() => null),
    reviewer_preview: async ({ projectId, lead }) =>
      desk.autoReviewer(
        projectId,
        lead ?? (await desk.defaultExecution(projectId).catch(() => null)),
      ),
    configure: ({ runId, team }) => {
      const run = store.get(runId);
      run.team = { ...team, lead: run.team.lead };
      record(
        run,
        "Team updated · workers " +
          describeExecution(run.team.worker ?? run.team.lead) +
          " · reviewer " +
          (run.team.reviewer
            ? describeExecution(run.team.reviewer)
            : "automatic (different lab)"),
      );
      store.save(run);
      dispatch(runId);
      return run.team;
    },
    projects: async () =>
      (await bb.sdk.projects.list({ includePersonal: true })).map(
        ({ id, name }) => ({ id, name }),
      ),
    membership: ({ threadId }) => store.forThread(threadId),
    start,
    assign: ({ runId, task }) => {
      const run = store.get(runId);
      if (run.status !== "open")
        throw new Error(
          run.status === "review"
            ? "The final review is in progress."
            : "Send the lead a direction to reopen the investigation.",
        );
      const [t] = createTickets(
        run,
        [{ title: task.split("\n")[0].slice(0, 160), description: task }],
        null,
        null,
      );
      store.save(run);
      dispatch(runId);
      return t.id;
    },
    steer: ({ runId, memberId, message }) =>
      desk.steer(runId, memberId, message),
    stop: ({ runId, memberId }) => desk.stop(runId, memberId),
    pause: ({ runId }) => desk.pauseRun(runId),
    resume: ({ runId }) => desk.resumeRun(runId),
    usage: () => readUsage(),
    export: ({ runId }) => repair(runId),
    retry: ({ runId, memberId }) => desk.retry(runId, memberId),
  });

  const toolCalls = new Map<
    string,
    (input: unknown, ctx: PluginAgentToolContext) => Promise<string>
  >();
  type Role = Member["role"];
  const toolRoles = new Map<string, Role[]>();
  type Identity = Awaited<ReturnType<Desk["identify"]>>;
  // Tools the lead may still use while the final reviewer works.
  const duringReview = new Set([
    "research_status",
    "research_search",
    "research_read",
    "research_review_submit",
  ]);
  function tool<S extends z.ZodObject, T>(
    name: string,
    description: string,
    parameters: S,
    roles: Role[],
    label: { pending: string; completed: string },
    execute: (
      input: z.output<S>,
      who: Identity,
      signal: AbortSignal,
    ) => Promise<T> | T,
    present?: (value: T) => PluginAgentToolResult,
  ) {
    toolRoles.set(name, roles);
    const call = async (raw: unknown, ctx: PluginAgentToolContext) => {
      const identity = await desk.identify(ctx.threadId);
      // Other workers may have committed notes while identity was resolving.
      const current = store.get(identity.run.id);
      const who = { run: current, member: target(current, identity.member.id) };
      if (who.member.paused && name !== "research_status")
        throw new Error("This assignment is paused. Resume it from the research desk.");
      if (!roles.includes(who.member.role))
        throw new Error(
          "This tool is for the " +
            roles.map((r) => (r === "collector" ? "workers" : r)).join(" or ") +
            ".",
        );
      if (who.run.status === "published" && name !== "research_status")
        throw new Error(
          "This investigation is published. Send a new direction from the desk to reopen it.",
        );
      if (who.run.status === "review" && !duringReview.has(name))
        throw new Error(
          "The final review is in progress. End your turn and wait for the reviewer's verdict.",
        );
      ctx.signal.throwIfAborted();
      return execute(parameters.parse(raw), who, ctx.signal);
    };
    toolCalls.set(name, async (raw, ctx) =>
      JSON.stringify(await call(raw, ctx)),
    );
    bb.agents.registerTool({
      name,
      description,
      parameters,
      presentation: { label, icon: { glyph: "Explore" } },
      execute: async (raw, ctx) => {
        const value = await call(raw, ctx);
        return present ? present(value) : JSON.stringify(value);
      },
    });
  }
  const everyone: Role[] = ["lead", "collector", "reviewer"];
  const boardView = (run: Run) =>
    run.tickets.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      parentId: t.parentId,
      worker: t.memberId
        ? workerName(run, target(run, t.memberId))
        : null,
      ...(t.status === "review" || t.status === "done"
        ? { result: t.result, review: t.review }
        : {}),
    }));
  tool(
    "research_status",
    "Read the brief, Kanban board, team, recent activity, the draft under review, and a page of source notes.",
    z.object({ offset: z.number().int().min(0).default(0) }),
    everyone,
    { pending: "Reading the research board", completed: "Read the research board" },
    ({ offset }, { run, member }) => ({
      brief: run.brief,
      status: run.status,
      paused: run.paused,
      you: { memberId: member.id, role: member.role, name: workerName(run, member) },
      maxWorkers: run.maxCollectors,
      board: boardView(run),
      members: run.members.map((m) => ({
        id: m.id,
        name: workerName(run, m),
        role: m.role,
        state: m.state,
        paused: m.paused,
        execution: describeExecution(m.execution),
      })),
      draft: run.draft,
      reviews: run.reviews,
      activity: run.log.slice(-16),
      totalSources: run.sources.length,
      sources: run.sources.slice(offset, offset + 8),
      vault: run.vault,
      exportError: run.exportError,
      display: boardDirective(run),
    }),
  );
  tool(
    "research_tickets_create",
    "Add tickets to the Kanban backlog. Workers pull them automatically. Use parentId when a ticket follows up on another.",
    z.object({
      tickets: z.array(ticketDraft).min(1).max(12),
      parentId: z.string().max(32).optional(),
    }),
    ["lead"],
    { pending: "Planning tickets", completed: "Planned tickets" },
    ({ tickets, parentId }, { run, member }) => {
      const created = createTickets(run, tickets, parentId ?? null, member.id);
      store.save(run);
      dispatch(run.id);
      return {
        created: created.map((t) => ({ id: t.id, title: t.title })),
        display: boardDirective(run),
      };
    },
  );
  tool(
    "research_ticket_review",
    "Review a ticket in the Review column: accept it, send it back for rework, or close it with follow-up tickets.",
    z.object({
      ticketId: z.string().max(32),
      decision: z.enum(["accept", "rework", "follow_up"]),
      note: z.string().trim().max(1600).default(""),
      followUps: z.array(ticketDraft).max(8).default([]),
    }),
    ["lead"],
    { pending: "Reviewing a ticket", completed: "Reviewed a ticket" },
    (input, { run, member }) => {
      const { ticket, created } = reviewTicket(run, member, input);
      store.save(run);
      dispatch(run.id);
      return {
        ticket: ticket.id,
        status: ticket.status,
        created: created.map((t) => t.id),
        remaining: openTickets(run).map((t) => t.id + " " + t.status),
        display: ticketDirective(run, ticket),
      };
    },
  );
  tool(
    "research_ticket_cancel",
    "Cancel a ticket that is no longer needed.",
    z.object({
      ticketId: z.string().max(32),
      reason: z.string().trim().min(1).max(800),
    }),
    ["lead"],
    { pending: "Cancelling a ticket", completed: "Cancelled a ticket" },
    ({ ticketId, reason }, { run, member }) => {
      const t = cancelTicket(run, member, ticketId, reason);
      store.save(run);
      return { ticket: t.id, status: t.status };
    },
  );
  tool(
    "research_direct",
    "Send a live direction to a worker by member ID.",
    z.object({ memberId: z.string(), message: brief }),
    ["lead"],
    { pending: "Directing a worker", completed: "Directed a worker" },
    ({ memberId, message }, { run }) => {
      const worker = target(run, memberId);
      if (worker.role !== "collector")
        throw new Error("Choose a worker.");
      if (worker.paused)
        throw new Error("This worker is paused. The researcher can resume it from the desk.");
      return desk.steer(run.id, memberId, message);
    },
  );
  tool(
    "research_claim",
    "Take the next ticket from the backlog (or return the one you already hold).",
    z.object({}),
    ["collector"],
    { pending: "Claiming a ticket", completed: "Claimed a ticket" },
    (_input, { run, member }) => {
      const t = claimTicket(run, member);
      if (!t)
        return {
          ticket: null,
          message: "The backlog is empty. End your turn with a one-line reply.",
        };
      store.save(run);
      const parent = t.parentId
        ? run.tickets.find((p) => p.id === t.parentId)
        : null;
      return {
        ticket: {
          id: t.id,
          title: t.title,
          description: t.description,
          reviewNote: t.review || undefined,
          previousResult: t.result ?? undefined,
          followUpOf: parent
            ? { id: parent.id, title: parent.title, result: parent.result }
            : undefined,
        },
        display: ticketDirective(run, t),
      };
    },
  );
  tool(
    "research_submit",
    "Move your ticket to Review with a summary, the supporting sourceIds, and open questions. Then end your turn.",
    z.object({
      ticketId: z.string().max(32),
      summary: z.string().trim().min(1).max(4000),
      sourceIds: z.array(z.string().max(128)).max(40),
      openQuestions: z.array(z.string().trim().min(1).max(600)).max(12).default([]),
    }),
    ["collector"],
    { pending: "Submitting a ticket", completed: "Submitted a ticket for review" },
    (input, { run, member }) => {
      const t = submitTicket(run, member, input);
      store.save(run);
      return {
        ticket: t.id,
        status: t.status,
        next: "End your turn now with a brief final reply for the lead.",
        display: ticketDirective(run, t),
      };
    },
  );
  const commitBrowse = (
    runId: string,
    browseId: string,
    patch: Partial<Browse>,
    screenshot?: Buffer | null,
  ) => {
    const fresh = store.get(runId);
    if (screenshot) {
      store.saveCapture(browseId, runId, screenshot);
      patch.screenshot = browseId;
    }
    finishBrowse(fresh, browseId, patch);
    return fresh;
  };
  const startBrowse = (
    run: Run,
    member: Member,
    kind: Browse["kind"],
    target: string,
    offset = 0,
  ) => {
    const { browse, dropped } = beginBrowse(run, member, kind, target, offset);
    store.save(run);
    store.dropCaptures(
      dropped.flatMap((b) => (b.screenshot ? [b.screenshot] : [])),
    );
    return browse;
  };
  tool(
    "research_search",
    "Discover public web sources with a Stagehand browser. Read promising results with research_read.",
    z.object({ query: z.string().trim().min(1).max(500) }),
    everyone,
    { pending: "Stagehand is searching the web", completed: "Stagehand searched the web" },
    async ({ query }, { run, member }, signal) => {
      const b = startBrowse(run, member, "search", query);
      try {
        const results = await searchWeb(query, await browserOptions(), signal);
        store.save(
          commitBrowse(run.id, b.id, {
            status: "done",
            title: query,
            results: results.map(({ title, url }) => ({
              title: title.slice(0, 240),
              url: url.slice(0, 2048),
            })),
          }),
        );
        return {
          results,
          display: directive("stagehand", { run: run.id, browse: b.id }),
        };
      } catch (error) {
        store.save(
          commitBrowse(run.id, b.id, {
            status: "failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        throw error;
      }
    },
  );
  tool(
    "research_read",
    "Read a public page in a Stagehand browser, save its provenance, and return text, links, and image candidates for research_save_image. Use offset for more text.",
    z.object({
      url: z.string().url().max(4096),
      offset: z.number().int().min(0).default(0),
    }),
    everyone,
    { pending: "Stagehand is reading a page", completed: "Stagehand read a page" },
    async ({ url, offset }, { run, member }, signal) => {
      const b = startBrowse(run, member, "read", url, offset);
      let page;
      try {
        page = await readPage(url, await browserOptions(), signal, offset);
      } catch (error) {
        store.save(
          commitBrowse(run.id, b.id, {
            status: "failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        throw error;
      }
      const fresh = commitBrowse(
        run.id,
        b.id,
        {
          status: "done",
          url: page.url,
          title: page.title,
          chars: page.text.length,
          total: page.total,
          links: page.links.length,
          images: page.images.length,
        },
        page.screenshot,
      );
      let source = fresh.sources.find((s) => s.url === page.url);
      if (!source) {
        source = {
          id: "S-" + randomUUID().slice(0, 12),
          url: page.url,
          title: page.title,
          excerpt: page.excerpt,
          capturedAt: new Date().toISOString(),
          memberId: member.id,
          notes: [],
        };
        fresh.sources.push(source);
        record(fresh, "Read · " + page.title);
      }
      finishBrowse(fresh, b.id, { sourceId: source.id });
      store.save(fresh);
      store.rememberImages(run.id, source.id, page.images);
      return {
        images: page.images,
        sourceId: source.id,
        url: source.url,
        title: source.title,
        text: page.text,
        links: page.links,
        nextOffset:
          offset + page.text.length < page.total
            ? offset + page.text.length
            : null,
        display: directive("stagehand", { run: run.id, browse: b.id }),
      };
    },
  );
  tool(
    "research_save_image",
    "Collect a representative image returned by research_read. Save its caption and stated credit/rights. Small images are also returned for visual inspection.",
    saveImageInput,
    ["lead", "collector"],
    { pending: "Saving an image", completed: "Saved an image" },
    (input, { run }, signal) => saveImage(run.id, input, signal),
    (img) => {
      const text = JSON.stringify(img);
      const file = store.imageFile(img.digest);
      if (!file || file.bytes.length > 2 * 1024 * 1024) return text;
      return {
        content: [
          { type: "text", text },
          {
            type: "image",
            mimeType: "image/" + (img.format === "jpg" ? "jpeg" : img.format),
            data: file.bytes.toString("base64"),
          },
        ],
      };
    },
  );
  tool(
    "research_note",
    "Attach an evidence summary, limitations, and searchable topic tags to a captured source.",
    noteInput,
    ["lead", "collector"],
    { pending: "Recording evidence", completed: "Recorded evidence" },
    ({ sourceId, ...input }, { run, member }) => {
      const s = run.sources.find((s) => s.id === sourceId);
      if (!s) throw new Error("Read the source first to obtain its sourceId.");
      if (
        !s.notes.some(
          (n) =>
            n.memberId === member.id &&
            n.summary === input.summary &&
            n.limitation === input.limitation &&
            n.tags.join() === input.tags.join(),
        )
      ) {
        s.notes.push({
          ...input,
          memberId: member.id,
          at: new Date().toISOString(),
        });
        const t = heldBy(run, member.id);
        if (t) event(run, t, "note", "Evidence · " + sourceTitle(s), member.id);
        else record(run, "Added evidence · " + s.title);
        store.save(run);
      }
      return { sourceId };
    },
  );
  tool(
    "research_publish",
    "Submit the evidence-linked synthesis. It goes to an independent final reviewer from a different AI lab before publication. Cite captured source IDs for every finding.",
    reportInput,
    ["lead"],
    { pending: "Requesting the final review", completed: "Requested the final review" },
    (report, { run }) => desk.requestReview(run.id, report),
  );
  tool(
    "research_review_submit",
    "Final reviewer only: record your verdict on the draft synthesis (approve or revise) with concrete issues.",
    reviewVerdict,
    ["reviewer"],
    { pending: "Submitting the review verdict", completed: "Submitted the review verdict" },
    (verdict, { run, member }) => desk.submitReview(run, member, verdict),
  );
  bb.agents.configure((ctx) => {
    const role = ctx.pluginMetadata.role;
    const managed =
      role === "lead" || role === "collector" || role === "reviewer";
    return {
      tools: managed
        ? [...toolCalls.keys()].filter((k) =>
            toolRoles.get(k)!.includes(role as Role),
          )
        : [],
      skills: managed ? ["research"] : [],
    };
  });

  const observe = (t: Parameters<Desk["discover"]>[0], detail?: string) => {
    const id = store.forThread(t.id);
    if (id) {
      const m = store.get(id).members.find((m) => m.threadId === t.id)!;
      if (desk.observe(id, m.id, t, detail)) return { id, m };
    }
  };
  const later = (p: Promise<unknown>) =>
    void p.catch((e) => bb.log.warn("Board update failed: " + String(e)));
  bb.events.on("thread.active", ({ thread }) => {
    const who = observe(thread);
    if (who?.m.paused) later(desk.interrupt(who.id, who.m.id));
  });
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    if (!observe(thread, lastAssistantText ?? undefined)) return;
    later(desk.settled(thread.id, lastAssistantText ?? ""));
  });
  bb.events.on("thread.failed", ({ thread, error }) => {
    if (observe(thread, error ?? "Thread failed"))
      later(desk.failed(thread.id, error ?? "thread failed"));
  });
  bb.events.on("turn.failed", (failure) => {
    const detail = capacityFailure(failure);
    if (!detail) return;
    later(desk.capacityReached(failure.threadId, detail));
    if (store.forThread(failure.threadId)) refreshUsage();
  });
  bb.events.on("message.queued", ({ entry }) => {
    later(desk.cancelAutomaticWake(entry));
  });
  bb.events.on("thread.archived", ({ thread }) => {
    observe(thread);
    later(desk.ended(thread.id, "thread archived"));
  });
  bb.events.on("thread.unarchived", ({ thread }) => { observe(thread); });
  bb.events.on("thread.deleted", ({ thread }) => {
    observe({ ...thread, deletedAt: thread.deletedAt || Date.now() });
    later(desk.ended(thread.id, "thread deleted"));
  });
  bb.background.service("recover-investigations", {
    async start(signal) {
      // Providers can announce a blocked window while BB still reports an
      // active turn. Inspect only updates that can change capacity.
      const unsubscribe = bb.sdk.subscribe({
        event: "thread:changed",
        callback: ({ id, metadata }) => {
          if (!id) return;
          if (metadata?.eventTypes?.includes("system/thread/interrupted"))
            later(desk.checkManualStop(id, signal));
          if (metadata?.eventTypes?.some((type) =>
            type === "provider/rateLimits/updated" || type === "provider/error")) {
            later(desk.checkCapacity(id, signal));
            if (store.forThread(id)) refreshUsage();
          }
        },
      });
      try {
        store.recoverExports();
        await desk.reconcile(signal);
        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
      } finally {
        unsubscribe();
      }
    },
  });

  // Keep the floating widget's usage current while research is running.
  bb.background.service("usage-monitor", {
    async start(signal) {
      while (!signal.aborted) {
        if (store.list().some((r) => r.status !== "published"))
          await readUsage().catch((e) =>
            bb.log.warn("Usage refresh failed: " + String(e)),
          );
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, USAGE_TTL_MS);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
      }
    },
  });

  const commands = [
    { name: "list", summary: "List investigations", usage: "bb research list" },
    {
      name: "start",
      summary: "Start a lead thread in the invoking project",
      usage: 'bb research start "Research question"',
    },
    {
      name: "status",
      summary: "Show an investigation and recent activity",
      usage: "bb research status [run-id]",
    },
    {
      name: "pause",
      summary: "Pause an investigation and stop its threads",
      usage: "bb research pause <run-id>",
    },
    {
      name: "resume",
      summary: "Resume a paused or stalled investigation",
      usage: "bb research resume <run-id>",
    },
    {
      name: "export",
      summary: "Rebuild the generated vault notes",
      usage: "bb research export <run-id>",
    },
    {
      name: "tool",
      summary: "Use a research tool from its assigned thread",
      usage: "bb research tool <tool-name> '<json>'",
    },
  ];
  bb.cli.register({
    name: "research",
    summary: "Coordinate research threads and build linked Obsidian vaults",
    commands,
    async run(argv, ctx) {
      const [cmd, ...args] = argv;
      const reply = (data: unknown) => ({
        exitCode: 0,
        stdout: JSON.stringify(data, null, 2),
      });
      if (cmd === "list")
        return reply(
          store
            .list()
            .map((r) => ({ id: r.id, title: r.title, status: r.status })),
        );
      if (cmd === "start" && ctx.projectId)
        return reply(
          await start(
            startInput.parse({
              projectId: ctx.projectId,
              brief: args.join(" "),
              maxCollectors: 3,
            }),
          ),
        );
      if (cmd === "export" && args[0]) return reply(repair(args[0]));
      if (cmd === "pause" && args[0]) return reply(await desk.pauseRun(args[0]));
      if (cmd === "resume" && args[0]) return reply(await desk.resumeRun(args[0]));
      if (cmd === "status") {
        const id = args[0] || (ctx.threadId && store.forThread(ctx.threadId));
        if (!id) throw new Error("Pass a run ID from bb research list.");
        const run = store.get(id);
        return reply({
          id,
          title: run.title,
          status: run.status,
          paused: run.paused,
          vault: run.vault,
          members: run.members,
          sourceCount: run.sourceCount,
          activity: run.log.slice(-20),
          exportError: run.exportError,
        });
      }
      if (cmd === "tool" && ctx.threadId && ctx.projectId) {
        const call = toolCalls.get(args[0]);
        if (!call)
          throw new Error(
            "Available tools: " + [...toolCalls.keys()].join(", "),
          );
        return {
          exitCode: 0,
          stdout: await call(JSON.parse(args.slice(1).join(" ") || "{}"), {
            threadId: ctx.threadId,
            projectId: ctx.projectId,
            signal: ctx.signal ?? new AbortController().signal,
          }),
        };
      }
      return {
        exitCode: !cmd || cmd === "--help" ? 0 : 1,
        stdout: commands.map((c) => c.usage).join("\n"),
      };
    },
  });
}
