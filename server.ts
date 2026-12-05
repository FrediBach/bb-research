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
  startInput,
  saveImageInput,
  type Run,
  type SavedImage,
} from "./contract";
import { readPage, searchWeb } from "./browser";
import { downloadImage } from "./media";
import { record, Store } from "./store";
import { active, Desk, target } from "./orchestration";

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
    projects: async () =>
      (await bb.sdk.projects.list({ includePersonal: true })).map(
        ({ id, name }) => ({ id, name }),
      ),
    membership: ({ threadId }) => store.forThread(threadId),
    start,
    assign: ({ runId, task }) => desk.launch(runId, "collector", task),
    steer: ({ runId, memberId, message }) =>
      desk.steer(runId, memberId, message),
    stop: ({ runId, memberId }) => desk.stop(runId, memberId),
    export: ({ runId }) => repair(runId),
    retry: ({ runId, memberId }) => desk.retry(runId, memberId),
  });

  const toolCalls = new Map<
    string,
    (input: unknown, ctx: PluginAgentToolContext) => Promise<string>
  >();
  const leadTools = new Set<string>();
  type Identity = Awaited<ReturnType<Desk["identify"]>>;
  function tool<S extends z.ZodObject, T>(
    name: string,
    description: string,
    parameters: S,
    execute: (
      input: z.output<S>,
      who: Identity,
      signal: AbortSignal,
    ) => Promise<T> | T,
    leadOnly = false,
    present?: (value: T) => PluginAgentToolResult,
  ) {
    if (leadOnly) leadTools.add(name);
    const call = async (raw: unknown, ctx: PluginAgentToolContext) => {
      const identity = await desk.identify(ctx.threadId);
      // Other collectors may have committed notes while identity was resolving.
      const current = store.get(identity.run.id);
      const who = { run: current, member: target(current, identity.member.id) };
      if (leadOnly && who.member.role !== "lead")
        throw new Error("Only the research lead can do this.");
      if (who.run.status === "published" && name !== "research_status")
        throw new Error(
          "This investigation is published. Send a new direction from the desk to reopen it.",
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
      execute: async (raw, ctx) => {
        const value = await call(raw, ctx);
        return present ? present(value) : JSON.stringify(value);
      },
    });
  }
  tool(
    "research_status",
    "Read the brief, assignments, recent directions, and a page of source notes.",
    z.object({ offset: z.number().int().min(0).default(0) }),
    ({ offset }, { run }) => ({
      brief: run.brief,
      status: run.status,
      maxCollectors: run.maxCollectors,
      members: run.members,
      activity: run.log.slice(-16),
      totalSources: run.sources.length,
      sources: run.sources.slice(offset, offset + 8),
      vault: run.vault,
      exportError: run.exportError,
    }),
  );
  tool(
    "research_assign",
    "Launch one collector child thread with a distinct research question.",
    z.object({ task: brief }),
    ({ task }, { run }) => desk.launch(run.id, "collector", task),
    true,
  );
  tool(
    "research_direct",
    "Send a live direction to a collector by assignment ID.",
    z.object({ memberId: z.string(), message: brief }),
    ({ memberId, message }, { run }) => {
      if (target(run, memberId).role !== "collector")
        throw new Error("Choose a collector.");
      return desk.steer(run.id, memberId, message);
    },
    true,
  );
  tool(
    "research_search",
    "Discover public web sources. Read promising results with research_read.",
    z.object({ query: z.string().trim().min(1).max(500) }),
    async ({ query }, { run, member }, signal) => {
      record(
        run,
        (member.role === "lead" ? "Lead" : "Collector") +
          " searched · " +
          query,
      );
      store.save(run);
      return searchWeb(query, await browserOptions(), signal);
    },
  );
  tool(
    "research_read",
    "Read a public page using Stagehand, save its provenance, and return text, links, and image candidates for research_save_image. Use offset for more text.",
    z.object({
      url: z.string().url().max(4096),
      offset: z.number().int().min(0).default(0),
    }),
    async ({ url, offset }, { run, member }, signal) => {
      record(run, "Reading · " + url);
      store.save(run);
      const page = await readPage(url, await browserOptions(), signal, offset);
      const fresh = store.get(run.id);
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
        store.save(fresh);
      }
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
      };
    },
  );
  tool(
    "research_save_image",
    "Collect a representative image returned by research_read. Save its caption and stated credit/rights. Small images are also returned for visual inspection.",
    saveImageInput,
    (input, { run }, signal) => saveImage(run.id, input, signal),
    false,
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
        record(run, "Added evidence · " + s.title);
        store.save(run);
      }
      return { sourceId };
    },
  );
  tool(
    "research_publish",
    "Publish or revise the Obsidian synthesis. Cite captured source IDs for every finding.",
    reportInput,
    (report, { run }) => {
      if (run.members.some((m) => m.role === "collector" && active(m)))
        throw new Error(
          "Collectors are still working. Wait for them to settle.",
        );
      const known = new Set(run.sources.map((s) => s.id));
      if (report.findings.some((f) => f.sourceIds.some((id) => !known.has(id))))
        throw new Error("A finding cites an unknown source ID.");
      run.report = report;
      run.status = "published";
      record(run, "Published synthesis");
      store.save(run);
      return { vault: run.vault, exportError: run.exportError };
    },
    true,
  );
  bb.agents.configure((ctx) => {
    const role = ctx.pluginMetadata.role;
    const managed = role === "lead" || role === "collector";
    return {
      tools: managed
        ? [...toolCalls.keys()].filter(
            (k) => role === "lead" || !leadTools.has(k),
          )
        : [],
      skills: managed ? ["research"] : [],
    };
  });

  const observe = (t: Parameters<Desk["discover"]>[0], detail?: string) => {
    const id = store.forThread(t.id);
    if (id) {
      const m = store.get(id).members.find((m) => m.threadId === t.id)!;
      desk.observe(id, m.id, t, detail);
    }
  };
  bb.events.on("thread.active", ({ thread }) => observe(thread));
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) =>
    observe(thread, lastAssistantText ?? undefined),
  );
  bb.events.on("thread.failed", ({ thread, error }) =>
    observe(thread, error ?? "Thread failed"),
  );
  bb.events.on("thread.archived", ({ thread }) => observe(thread));
  bb.events.on("thread.unarchived", ({ thread }) => observe(thread));
  bb.events.on("thread.deleted", ({ thread }) =>
    observe({ ...thread, deletedAt: thread.deletedAt || Date.now() }),
  );
  bb.background.service("recover-investigations", {
    async start(signal) {
      store.recoverExports();
      await desk.reconcile(signal);
      if (!signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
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
      if (cmd === "status") {
        const id = args[0] || (ctx.threadId && store.forThread(ctx.threadId));
        if (!id) throw new Error("Pass a run ID from bb research list.");
        const run = store.get(id);
        return reply({
          id,
          title: run.title,
          status: run.status,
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
