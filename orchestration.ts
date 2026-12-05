import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import {
  labOf,
  MAX_REVIEW_ROUNDS,
  type Execution,
  type Member,
  type Review,
  type Run,
  type reportInput,
  type reviewVerdict,
  type startInput,
} from "./contract";
import { slug } from "./vault";
import { Store, record } from "./store";
import {
  directive,
  event,
  heldBy,
  openTickets,
  release,
  submit,
  workerName,
} from "./board";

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
const gone = (m: Member) =>
  !m.threadId || ["archived", "deleted", "failed"].includes(m.state);
export function target(run: Run, memberId: string) {
  const m = run.members.find((m) => m.id === memberId);
  if (!m)
    throw new Error("This assignment does not belong to the investigation.");
  return m;
}
function findLast<T>(items: T[], match: (item: T) => boolean) {
  for (let i = items.length - 1; i >= 0; i--)
    if (match(items[i])) return items[i];
  return undefined;
}
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const describeExecution = (e: Execution | null) =>
  e ? e.providerId + " · " + e.model + " · " + e.reasoningLevel : "BB default";

const DISPLAY =
  " Tool results include a `display` directive (for example ::research-board{run=\"…\"}). Put it on its own line in your next message so the user sees the live view in this conversation.";
const PROMPTS = {
  lead: (run: Run) =>
    "You lead this research investigation, which runs on a Kanban board (Backlog → In progress → Review → Done). " +
    "1) Plan: split the brief into focused tickets with research_tickets_create. Give every ticket a short title and a self-contained description with acceptance criteria. " +
    "2) Workers (up to " +
    run.maxCollectors +
    " in parallel) pull tickets from the board on their own; you never spawn them. " +
    "3) When a worker submits a ticket, BB notifies you. Inspect the result and its sources with research_status, then call research_ticket_review: accept, rework (say exactly what is missing), or follow_up (close it and describe follow-up tickets). Cancel obsolete tickets with research_ticket_cancel. " +
    "4) While workers are busy and nothing awaits review, end your turn and wait for notifications. " +
    "5) When every ticket is done or cancelled, call research_publish with an evidence-linked synthesis. This sends the draft to an independent final reviewer from a different AI lab. If it asks for revisions, address them (follow-up tickets if evidence is missing) and call research_publish again. " +
    "Address user directions throughout." +
    DISPLAY,
  collector: () =>
    "You are a research worker on this investigation's Kanban board. Each turn: " +
    "1) call research_claim to take exactly one ticket; if it returns no ticket, end your turn. " +
    "2) Investigate only that ticket with research_search and research_read (a Stagehand browser). Record evidence for each useful source with research_note. " +
    "3) Call research_submit with a summary, the sourceIds that support it, and open questions. " +
    "4) End your turn with a brief final reply; BB forwards it to the lead, who reviews the ticket. Report gaps and failures honestly. " +
    "After each research_search or research_read, write one short progress line that includes the returned display directive on its own line, so the browser session appears in this thread." +
    " When the question concerns visual work (such as posters, art, or design), collect representative examples using research_save_image on research_read image candidates. Select the actual work and preserve the source attribution.",
  reviewer: () =>
    "You are the independent final reviewer of this investigation. You come from a different AI lab than the team that produced it, so do not defer to its conclusions. " +
    "Use research_status (advance offset in steps of eight) to read the draft synthesis, the tickets and every source note. Verify load-bearing, surprising or weakly supported claims against their cited sources; re-read pages with research_read when needed. " +
    "Check that each finding is supported by the cited sources, that nothing is overclaimed, that contradictions, limitations and dates are disclosed, and that the brief is fully covered. " +
    "Then call research_review_submit once: approve if it is publishable (minor issues allowed), otherwise revise with concrete, actionable issues that cite sourceIds. End your turn with a short summary of your verdict.",
};

export class Desk {
  private chains = new Map<string, Promise<unknown>>();
  // Members the researcher stopped; the dispatcher leaves them alone until
  // they receive a direction.
  private paused = new Set<string>();
  constructor(
    readonly bb: BbPluginApi,
    readonly store: Store,
  ) {}
  // Board decisions read-modify-write the run around awaits (spawn, send).
  // Serialize them per investigation so two events cannot over-assign.
  private serial<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.chains.get(runId) ?? Promise.resolve())
      .catch(() => {})
      .then(fn);
    this.chains.set(runId, next);
    return next;
  }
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
      projectId: input.projectId,
      brief: input.brief,
      maxCollectors: input.maxCollectors,
      team: input.team ?? { lead: null, worker: null, reviewer: null },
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
      tickets: [],
      browsing: [],
      draft: null,
      reviews: [],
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
    return this.launch(runId, m.role, m.task, {
      retryId: memberId,
      execution: m.execution,
    });
  }
  executionFor(run: Run, role: Member["role"]) {
    return role === "lead"
      ? run.team.lead
      : role === "collector"
        ? (run.team.worker ?? run.team.lead)
        : run.team.reviewer;
  }
  async launch(
    runId: string,
    role: Member["role"],
    task: string,
    opts: { retryId?: string; execution?: Execution | null } = {},
  ) {
    const run = this.store.get(runId);
    if (
      run.status === "published" ||
      (run.status === "review" && role !== "reviewer")
    )
      throw new Error(
        run.status === "review"
          ? "The final review is in progress."
          : "Reopen the investigation by sending the lead a direction.",
      );
    const lead = run.members.find((m) => m.role === "lead");
    if (role !== "lead" && !lead?.threadId)
      throw new Error("Start the research lead first.");
    if (
      role === "collector" &&
      run.members.filter((m) => m.role === role && active(m)).length >=
        run.maxCollectors
    )
      throw new Error(
        "All worker slots are occupied. Wait for a worker to settle or steer an existing one.",
      );
    const execution =
      opts.execution !== undefined
        ? opts.execution
        : this.executionFor(run, role);
    const m: Member = opts.retryId
      ? target(run, opts.retryId)
      : {
          id: randomUUID(),
          role,
          task,
          state: "launching",
          threadId: null,
          detail: "",
          observedAt: 0,
          execution,
        };
    m.state = "launching";
    m.detail = "";
    m.execution = execution;
    if (!opts.retryId) run.members.push(m);
    if (role === "collector" && !opts.retryId) m.task = workerName(run, m);
    record(
      run,
      (role === "lead"
        ? "Started investigation · " + task
        : role === "collector"
          ? "Started " + m.task
          : "Started final reviewer") +
        " · " +
        describeExecution(execution),
    );
    this.store.save(run);
    try {
      const parent =
        role !== "lead"
          ? await this.bb.sdk.threads.get({ threadId: lead!.threadId! })
          : null;
      const thread = await this.bb.sdk.threads.spawn({
        projectId: run.projectId,
        environment: parent?.environmentId
          ? { type: "reuse", environmentId: parent.environmentId }
          : { type: "project-default" },
        ...(parent
          ? {
              parentThreadId: parent.id,
              parentNotifications: "auto",
            }
          : {}),
        ...(execution
          ? {
              providerId: execution.providerId,
              model: execution.model,
              reasoningLevel: execution.reasoningLevel,
              ...(execution.serviceTier
                ? { serviceTier: execution.serviceTier }
                : {}),
            }
          : parent
            ? { providerId: parent.providerId }
            : {}),
        prompt:
          PROMPTS[role](run) +
          "\n\nResearch brief\n" +
          run.brief +
          (role === "collector"
            ? "\n\nStart now: call research_claim."
            : role === "reviewer"
              ? "\n\nStart now: call research_status."
              : ""),
        title:
          (role === "lead"
            ? "Research · "
            : role === "collector"
              ? m.task + " · "
              : "Final review · ") + run.title.slice(0, 90),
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

  // Keep the board moving: wake idle workers and open new worker threads
  // (up to the concurrency limit) while backlog tickets are unclaimed.
  dispatch(runId: string) {
    return this.serial(runId, async () => {
      const run = this.store.get(runId);
      if (run.status !== "open") return;
      if (!run.members.some((m) => m.role === "lead" && m.threadId)) return;
      const todo = run.tickets.filter((t) => t.status === "todo").length;
      if (!todo) return;
      const workers = run.members.filter((m) => m.role === "collector");
      let busy = workers.filter(active).length;
      // Active workers without a ticket are about to claim one.
      let needed =
        todo -
        workers.filter((m) => active(m) && !heldBy(run, m.id)).length;
      const idle = workers.filter(
        (m) =>
          m.threadId &&
          ["idle", "error"].includes(m.state) &&
          !this.paused.has(m.id) &&
          !heldBy(run, m.id),
      );
      for (const m of idle) {
        if (needed <= 0 || busy >= run.maxCollectors) break;
        if (
          await this.wake(
            runId,
            m.id,
            "New work is on the board. Call research_claim and work the next ticket.",
          )
        ) {
          needed--;
          busy++;
        }
      }
      while (needed > 0 && busy < run.maxCollectors) {
        try {
          await this.launch(runId, "collector", "Board worker");
        } catch (error) {
          this.bb.log.warn("Could not start a worker: " + messageOf(error));
          break;
        }
        needed--;
        busy++;
      }
    });
  }
  private async wake(runId: string, memberId: string, text: string) {
    const run = this.store.get(runId),
      m = target(run, memberId);
    if (gone(m)) return false;
    const previous = m.state;
    m.state = "pending";
    this.store.save(run);
    try {
      await this.bb.sdk.threads.send({
        threadId: m.threadId!,
        mode: "steer-if-active",
        input: [{ type: "text", text, mentions: [] }],
      });
      return true;
    } catch (error) {
      const fresh = this.store.get(runId),
        member = target(fresh, memberId);
      if (member.state === "pending") member.state = previous;
      record(fresh, "Could not wake " + member.task + " · " + messageOf(error));
      this.store.save(fresh);
      return false;
    }
  }
  // A member's turn ended. Workers hand in one ticket per turn; remind a
  // worker that forgot once, then submit its final reply for review.
  async settled(threadId: string, lastText: string) {
    const runId = this.store.forThread(threadId);
    if (!runId) return;
    await this.serial(runId, async () => {
      const run = this.store.get(runId),
        m = run.members.find((m) => m.threadId === threadId);
      if (!m) return;
      if (m.role === "reviewer") return this.abandonReview(run, m, lastText);
      if (m.role !== "collector" || this.paused.has(m.id)) return;
      const t = heldBy(run, m.id);
      if (!t) return;
      if (!t.nudged) {
        t.nudged = true;
        event(run, t, "nudged", "Reminded the worker to submit", null);
        this.store.save(run);
        await this.wake(
          runId,
          m.id,
          "You still hold " +
            t.id +
            ". Call research_submit for it now (summary, sourceIds, open questions), then end your turn.",
        );
        return;
      }
      const sourceIds = [
        ...new Set(
          run.browsing
            .filter((b) => b.ticketId === t.id && b.sourceId)
            .map((b) => b.sourceId!),
        ),
      ];
      submit(
        run,
        m,
        {
          ticketId: t.id,
          summary: lastText.trim().slice(0, 2400) || "The worker gave no reply.",
          sourceIds,
          openQuestions: [],
        },
        true,
      );
      this.store.save(run);
    });
    await this.dispatch(runId);
  }
  // A member's thread failed, was archived, or was deleted.
  async ended(threadId: string, reason: string) {
    const runId = this.store.forThread(threadId);
    if (!runId) return;
    await this.serial(runId, async () => {
      const run = this.store.get(runId),
        m = run.members.find((m) => m.threadId === threadId);
      if (!m) return;
      if (m.role === "reviewer") return this.abandonReview(run, m, reason);
      if (release(run, m.id, reason)) this.store.save(run);
    });
    await this.dispatch(runId);
  }
  private abandonReview(run: Run, m: Member, text: string) {
    const r = findLast(run.reviews, (r) => r.memberId === m.id && !r.completedAt,
    );
    if (!r) return;
    r.completedAt = new Date().toISOString();
    r.summary =
      "The reviewer ended without a structured verdict. " +
      text.trim().slice(0, 2400);
    run.status = "open";
    record(run, "Final review round " + r.round + " ended without a verdict");
    this.store.save(run);
  }

  async projectDefaults(projectId: string): Promise<Execution | null> {
    const d = await this.bb.sdk.projects.defaultExecutionOptions({
      projectId,
    });
    return d
      ? {
          providerId: d.providerId,
          model: d.model,
          reasoningLevel: d.reasoningLevel,
          ...(d.serviceTier ? { serviceTier: d.serviceTier } : {}),
        }
      : null;
  }
  // Most projects store no execution defaults; then use the first available
  // harness in BB's provider order with its default model and effort.
  async defaultExecution(projectId: string): Promise<Execution | null> {
    const project = await this.projectDefaults(projectId).catch(() => null);
    if (project) return project;
    for (const p of await this.bb.sdk.providers.list()) {
      if (!p.available) continue;
      try {
        const catalog = await this.bb.sdk.providers.models({
          providerId: p.id,
          projectId,
          preferCached: true,
        });
        const m =
          catalog.models.find((m) => m.isDefault) ?? catalog.models[0];
        if (!catalog.modelLoadError && m)
          return {
            providerId: p.id,
            model: m.model,
            reasoningLevel: m.defaultReasoningEffort,
          };
      } catch {
        /* Try the next harness. */
      }
    }
    return null;
  }
  async leadExecution(run: Run): Promise<Execution | null> {
    if (run.team.lead) return run.team.lead;
    const lead = run.members.find((m) => m.role === "lead");
    if (lead?.threadId)
      try {
        const [thread, options] = await Promise.all([
          this.bb.sdk.threads.get({ threadId: lead.threadId }),
          this.bb.sdk.threads.defaultExecutionOptions({
            threadId: lead.threadId,
          }),
        ]);
        if (options)
          return {
            providerId: thread.providerId,
            model: options.model,
            reasoningLevel: options.reasoningLevel,
          };
      } catch {
        /* Fall back to the project's defaults. */
      }
    return this.defaultExecution(run.projectId).catch(() => null);
  }
  // The strongest default model from an available harness whose lab differs
  // from the lead's, at the highest effort short of auto-delegation.
  async autoReviewer(projectId: string, lead: Execution | null) {
    const leadLab = lead ? labOf(lead.providerId, lead.model) : "Unknown";
    const preferred = ["codex", "claude-code"];
    const providers = (await this.bb.sdk.providers.list())
      .filter((p) => p.available)
      .sort(
        (a, b) =>
          (preferred.indexOf(a.id) + 1 || 99) -
          (preferred.indexOf(b.id) + 1 || 99),
      );
    let fallback: { execution: Execution; lab: string } | null = null;
    for (const p of providers) {
      let catalog;
      try {
        catalog = await this.bb.sdk.providers.models({
          providerId: p.id,
          projectId,
          preferCached: true,
        });
      } catch {
        continue;
      }
      if (catalog.modelLoadError || !catalog.models.length) continue;
      const m = catalog.models.find((m) => m.isDefault) ?? catalog.models[0];
      const efforts = m.supportedReasoningEfforts.map((e) => e.reasoningEffort);
      const execution: Execution = {
        providerId: p.id,
        model: m.model,
        reasoningLevel:
          ["xhigh", "max", "high"].find((l) => efforts.includes(l)) ??
          m.defaultReasoningEffort,
      };
      const lab = labOf(p.id, m.model);
      if (lab !== "Unknown" && lab !== leadLab)
        return {
          execution,
          lab,
          leadLab,
          note: lab + " reviews research led by " + leadLab + ".",
        };
      fallback ??= { execution, lab };
    }
    return {
      execution: fallback?.execution ?? null,
      lab: fallback?.lab ?? "Unknown",
      leadLab,
      note:
        "No harness from a lab other than " +
        leadLab +
        " is available, so the review is not independent. Enable another lab's harness in BB for a cross-lab review.",
    };
  }
  async pickReviewer(run: Run) {
    const lead = await this.leadExecution(run);
    if (!run.team.reviewer) return this.autoReviewer(run.projectId, lead);
    const leadLab = lead ? labOf(lead.providerId, lead.model) : "Unknown";
    const lab = labOf(run.team.reviewer.providerId, run.team.reviewer.model);
    return {
      execution: run.team.reviewer,
      lab,
      leadLab,
      note:
        lab === leadLab
          ? "The chosen reviewer is from the same lab as the lead (" + lab + ")."
          : lab + " reviews research led by " + leadLab + ".",
    };
  }
  // research_publish: hand the draft to an independent reviewer, or publish
  // once the review budget is spent.
  async requestReview(runId: string, report: z.infer<typeof reportInput>) {
    const run = this.store.get(runId);
    if (run.status === "review")
      throw new Error("The final review is already in progress. Wait for it.");
    const open = openTickets(run);
    if (open.length)
      throw new Error(
        "Settle the board first. Open tickets: " +
          open.map((t) => t.id + " (" + t.status + ")").join(", ") +
          ". Review, cancel, or wait for them.",
      );
    if (run.members.some((m) => m.role === "collector" && active(m)))
      throw new Error("Workers are still working. Wait for them to settle.");
    const known = new Set(run.sources.map((s) => s.id));
    if (report.findings.some((f) => f.sourceIds.some((id) => !known.has(id))))
      throw new Error("A finding cites an unknown source ID.");
    const revisions = run.reviews.filter((r) => r.verdict === "revise").length;
    if (revisions >= MAX_REVIEW_ROUNDS) {
      run.report = report;
      run.draft = null;
      run.status = "published";
      record(
        run,
        "Published after " + revisions + " final review rounds requested revisions",
      );
      this.store.save(run);
      return { status: "published" as const, vault: run.vault };
    }
    const pick = await this.pickReviewer(run);
    const fresh = this.store.get(runId);
    const r: Review = {
      round: fresh.reviews.length + 1,
      memberId: null,
      requestedAt: new Date().toISOString(),
      completedAt: null,
      execution: pick.execution,
      lab: pick.lab,
      leadLab: pick.leadLab,
      note: pick.note,
      verdict: null,
      summary: "",
      issues: [],
    };
    fresh.reviews.push(r);
    fresh.draft = report;
    fresh.status = "review";
    record(
      fresh,
      "Final review round " +
        r.round +
        " · " +
        describeExecution(pick.execution) +
        " · " +
        pick.note,
    );
    this.store.save(fresh);
    const same = (a: Execution | null, b: Execution | null) =>
      a?.providerId === b?.providerId &&
      a?.model === b?.model &&
      a?.reasoningLevel === b?.reasoningLevel;
    const previous = findLast(fresh.members, (m) => m.role === "reviewer" && !gone(m) && same(m.execution, pick.execution),
    );
    let memberId: string | null = null;
    try {
      if (
        previous &&
        (await this.wake(
          runId,
          previous.id,
          "Round " +
            r.round +
            ": the lead revised the draft after your review. Re-check it with research_status, verify the changes, and call research_review_submit.",
        ))
      )
        memberId = previous.id;
      else
        memberId = await this.launch(runId, "reviewer", "Final review", {
          execution: pick.execution,
        });
    } catch (error) {
      const failed = this.store.get(runId);
      const round = failed.reviews.find((x) => x.round === r.round)!;
      round.completedAt = new Date().toISOString();
      round.summary = "Could not start the reviewer · " + messageOf(error);
      failed.status = "open";
      this.store.save(failed);
      throw error;
    }
    const saved = this.store.get(runId);
    saved.reviews.find((x) => x.round === r.round)!.memberId = memberId;
    this.store.save(saved);
    return {
      status: "review" as const,
      round: r.round,
      reviewer: describeExecution(pick.execution),
      note: pick.note,
      display: directive("research-review", {
        run: runId,
        round: String(r.round),
      }),
    };
  }
  submitReview(
    run: Run,
    m: Member,
    verdict: z.infer<typeof reviewVerdict>,
  ) {
    const r = findLast(run.reviews, (r) => r.memberId === m.id && !r.completedAt,
    );
    if (!r || run.status !== "review")
      throw new Error("No final review awaits your verdict.");
    const known = new Set(run.sources.map((s) => s.id));
    r.verdict = verdict.verdict;
    r.summary = verdict.summary;
    r.issues = verdict.issues.map((i) => ({
      ...i,
      sourceIds: i.sourceIds.filter((id) => known.has(id)),
    }));
    r.completedAt = new Date().toISOString();
    if (verdict.verdict === "approve") {
      run.report = run.draft;
      run.draft = null;
      run.status = "published";
      record(run, "Final reviewer approved · published synthesis");
    } else {
      run.status = "open";
      record(
        run,
        "Final reviewer requested revisions · " + r.issues.length + " issues",
      );
    }
    this.store.save(run);
    return {
      verdict: r.verdict,
      display: directive("research-review", {
        run: run.id,
        round: String(r.round),
      }),
    };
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
      record(run, workerName(run, m) + " · " + state);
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
        "Open a research lead, worker or reviewer thread to use this tool.",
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
        "Wait for a worker slot before resuming this worker.",
      );
    const previousState = m.state,
      previousStatus = run.status;
    if (waking) m.state = "pending";
    // A direction to the lead reopens a published investigation.
    if (run.status === "published") run.status = "open";
    this.paused.delete(m.id);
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
        "Direction to " + workerName(fresh, m) + " · " + message,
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
    this.paused.add(m.id);
    const result = await this.bb.sdk.threads.stop({ threadId: m.threadId });
    const thread = await this.bb.sdk.threads.get({ threadId: m.threadId });
    this.observe(runId, m.id, thread, "Stopped by researcher.");
    const run = this.store.get(runId);
    if (release(run, m.id, "worker stopped by the researcher"))
      this.store.save(run);
    await this.dispatch(runId);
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
      release(run, m.id, m.detail);
      this.store.save(run);
    }
    for (const r of this.store.list())
      if (r.status === "open" && !signal.aborted)
        await this.dispatch(r.id).catch(() => {});
  }
}
