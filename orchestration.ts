import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import type { Member, Run, startInput } from "./contract";
import { slug } from "./vault";
import { Store, record } from "./store";

type Thread = Pick<
  Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["spawn"]>>,
  | "id"
  | "projectId"
  | "updatedAt"
  | "deletedAt"
  | "archivedAt"
  | "originPluginId"
  | "status"
>;
export const active = (m: Member) =>
  ["pending", "starting", "active", "stopping", "launching"].includes(m.state);
export function target(run: Run, memberId: string) {
  const m = run.members.find((m) => m.id === memberId);
  if (!m)
    throw new Error("This assignment does not belong to the investigation.");
  return m;
}
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
export class Desk {
  constructor(
    readonly bb: BbPluginApi,
    readonly store: Store,
  ) {}
  async start(input: z.infer<typeof startInput>, directory: string) {
    const root = directory.trim() || join(homedir(), "BB Research");
    if (!isAbsolute(root))
      throw new Error(
        "Set Vault directory to an absolute path on the BB server.",
      );
    const id = randomUUID(),
      now = new Date().toISOString();
    const title = input.brief.split("\n")[0].slice(0, 100);
    const run: Run = {
      ...input,
      id,
      title,
      createdAt: now,
      updatedAt: now,
      status: "open",
      vault: join(
        root,
        now.slice(0, 10) + "-" + slug(title) + "-" + id.slice(0, 8),
      ),
      sourceCount: 0,
      collectorCount: 0,
      sources: [],
      members: [],
      log: [],
      report: null,
      exportError: null,
    };
    this.store.save(run);
    try {
      await this.launch(id, "lead", input.brief);
    } catch (error) {
      // The desk can open the failed assignment and retry it in place.
      if (!this.store.get(id).members.some((m) => m.state === "failed"))
        throw error;
    }
    return id;
  }
  async retry(runId: string, memberId: string) {
    const m = target(this.store.get(runId), memberId);
    if (m.threadId || m.state !== "failed")
      throw new Error("Only a failed launch can be retried.");
    return this.launch(runId, m.role, m.task, memberId);
  }
  async launch(
    runId: string,
    role: Member["role"],
    task: string,
    retryId?: string,
  ) {
    const run = this.store.get(runId);
    if (run.status !== "open")
      throw new Error(
        "Reopen the investigation by sending the lead a direction.",
      );
    const lead = run.members.find((m) => m.role === "lead");
    if (role === "collector" && !lead?.threadId)
      throw new Error("Start the research lead first.");
    if (
      role === "collector" &&
      run.members.filter((m) => m.role === role && active(m)).length >=
        run.maxCollectors
    )
      throw new Error(
        "All collector slots are occupied. Wait for an assignment to settle or steer an existing collector.",
      );
    const m: Member = retryId
      ? target(run, retryId)
      : {
          id: randomUUID(),
          role,
          task,
          state: "launching",
          threadId: null,
          detail: "",
          observedAt: 0,
        };
    m.state = "launching";
    m.detail = "";
    if (!retryId) run.members.push(m);
    record(
      run,
      (role === "lead" ? "Started investigation" : "Assigned collector") +
        " · " +
        task,
    );
    this.store.save(run);
    try {
      const parent =
        role === "collector"
          ? await this.bb.sdk.threads.get({ threadId: lead!.threadId! })
          : null;
      const prompt =
        role === "lead"
          ? "Coordinate this research investigation. Use research_assign for distinct questions (up to " +
            run.maxCollectors +
            " concurrent collectors). Use research_status to review notes. Publish an evidence-linked synthesis with research_publish after collectors settle. Address user steering throughout."
          : "Investigate only your assignment. Use research_search and research_read, record source-specific summaries and limitations with research_note, then send your findings in your final reply to the lead. Report gaps and failures honestly.";
      const thread = await this.bb.sdk.threads.spawn({
        projectId: run.projectId,
        environment: parent?.environmentId
          ? { type: "reuse", environmentId: parent.environmentId }
          : { type: "project-default" },
        ...(parent
          ? {
              parentThreadId: parent.id,
              parentNotifications: "auto",
              providerId: parent.providerId,
            }
          : {}),
        prompt:
          prompt +
          " When the question concerns visual work (such as posters, art, or design), collect representative examples using research_save_image on research_read image candidates. Select the actual work and preserve the source attribution." +
          "\n\nResearch brief\n" +
          run.brief +
          (parent ? "\n\nYour assignment\n" + task : ""),
        title: (parent ? "Collect · " : "Research · ") + task.slice(0, 90),
        pluginMetadata: { runId, memberId: m.id, role },
      });
      this.observe(runId, m.id, thread);
    } catch (error) {
      const fresh = this.store.get(runId),
        member = target(fresh, m.id);
      if (!member.threadId) {
        member.state = "failed";
        member.detail = messageOf(error);
        record(fresh, "Could not start " + role + " · " + member.detail);
        this.store.save(fresh);
      }
      throw error;
    }
    return m.id;
  }
  observe(id: string, memberId: string, thread: Thread, detail?: string) {
    const run = this.store.get(id),
      m = target(run, memberId);
    if (
      thread.projectId !== run.projectId ||
      thread.originPluginId !== this.bb.pluginId ||
      (m.threadId && m.threadId !== thread.id)
    )
      return;
    if (thread.updatedAt < m.observedAt) return;
    const state = thread.deletedAt
      ? "deleted"
      : thread.archivedAt
        ? "archived"
        : thread.status;
    if (
      m.state === state &&
      m.threadId === thread.id &&
      (!detail || detail === m.detail)
    )
      return;
    m.threadId = thread.id;
    m.observedAt = thread.updatedAt;
    if (m.state !== state)
      record(
        run,
        (m.role === "lead" ? "Lead" : m.task.slice(0, 70)) + " · " + state,
      );
    m.state = state;
    if (detail) m.detail = detail.slice(0, 1800);
    this.store.save(run);
  }
  async identify(threadId: string) {
    let id = this.store.forThread(threadId);
    if (!id) {
      const t = await this.bb.sdk.threads.get({ threadId });
      if (t.originPluginId === this.bb.pluginId) await this.discover(t);
      id = this.store.forThread(threadId);
    }
    if (!id)
      throw new Error(
        "Open a research lead or collector thread to use this tool.",
      );
    const run = this.store.get(id);
    return { run, member: run.members.find((m) => m.threadId === threadId)! };
  }
  async discover(t: Thread) {
    const meta = await this.bb.sdk.threads.getPluginMetadata({
      threadId: t.id,
    });
    if (typeof meta.runId !== "string" || typeof meta.memberId !== "string")
      return;
    const run = this.store.find(meta.runId);
    if (run?.members.some((m) => m.id === meta.memberId))
      this.observe(run.id, meta.memberId, t);
  }
  async steer(runId: string, memberId: string, message: string) {
    const run = this.store.get(runId),
      m = target(run, memberId);
    if (!m.threadId || ["archived", "deleted"].includes(m.state))
      throw new Error("This thread is unavailable.");
    const waking = !active(m);
    if (
      waking &&
      m.role === "collector" &&
      run.members.filter((x) => x.role === "collector" && active(x)).length >=
        run.maxCollectors
    )
      throw new Error(
        "Wait for a collector slot before resuming this assignment.",
      );
    const previousState = m.state,
      previousStatus = run.status;
    if (waking) m.state = "pending";
    run.status = "open";
    this.store.save(run);
    try {
      const result = await this.bb.sdk.threads.send({
        threadId: m.threadId,
        mode: "steer-if-active",
        input: [{ type: "text", text: message, mentions: [] }],
      });
      const fresh = this.store.get(runId);
      record(
        fresh,
        "Direction to " +
          (m.role === "lead" ? "lead" : m.task.slice(0, 70)) +
          " · " +
          message,
      );
      this.store.save(fresh);
      return result.delivery;
    } catch (error) {
      const fresh = this.store.get(runId),
        member = target(fresh, memberId);
      if (
        waking &&
        member.state === "pending" &&
        member.observedAt === m.observedAt
      )
        member.state = previousState;
      if (fresh.updatedAt === run.updatedAt) fresh.status = previousStatus;
      record(fresh, "Direction failed · " + messageOf(error));
      this.store.save(fresh);
      throw error;
    }
  }
  async stop(runId: string, memberId: string) {
    const m = target(this.store.get(runId), memberId);
    if (!m.threadId) throw new Error("This assignment has no thread yet.");
    const result = await this.bb.sdk.threads.stop({ threadId: m.threadId });
    const thread = await this.bb.sdk.threads.get({ threadId: m.threadId });
    this.observe(runId, m.id, thread, "Stopped by researcher.");
    return result.status;
  }
  async reconcile(signal: AbortSignal) {
    // BB does not replay events missed while unloaded. Metadata also recovers
    // spawns that succeeded just before a process restart.
    const before = this.store.list().flatMap((r) =>
      this.store
        .get(r.id)
        .members.filter((m) => m.state !== "deleted")
        .map((m) => ({ runId: r.id, ...m })),
    );
    const seen = new Set<string>();
    for (const archived of [false, true]) {
      for (let offset = 0; ; offset += 100) {
        signal.throwIfAborted();
        const page = await this.bb.sdk.threads.list({
          originPluginId: this.bb.pluginId,
          limit: 100,
          offset,
          archived,
          includeHidden: true,
          signal,
        });
        for (const t of page) {
          seen.add(t.id);
          const id = this.store.forThread(t.id);
          if (id) {
            const m = this.store
              .get(id)
              .members.find((m) => m.threadId === t.id)!;
            this.observe(id, m.id, t);
          } else await this.discover(t);
        }
        if (page.length < 100) break;
      }
    }
    for (const old of before) {
      const run = this.store.get(old.runId),
        m = target(run, old.id);
      if (m.threadId && seen.has(m.threadId)) continue;
      if (
        m.state !== old.state ||
        m.observedAt !== old.observedAt ||
        m.threadId !== old.threadId
      )
        continue;
      if (m.threadId) {
        m.state = "deleted";
        m.detail = "Thread no longer exists in BB.";
      } else if (m.state === "launching") {
        m.state = "failed";
        m.detail = "Launch was interrupted. Retry the assignment.";
      } else continue;
      record(run, m.detail);
      this.store.save(run);
    }
  }
}
