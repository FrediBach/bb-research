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
  WORKING,
} from "./contract";
import { slug } from "./vault";
import { Store, record } from "./store";
import { capacityText, readCapacity } from "./capacity";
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
  | "providerId"
  | "status"
>;
type QueuedMessage = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["queue"]["list"]>>[number];
export const active = (m: Member) => !m.paused && WORKING.includes(m.state);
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
  private reconciling = false;
  private interrupts = new Map<string, Promise<string>>();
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
      paused: false,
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
    const providerId = execution?.providerId ?? lead?.providerId;
    if (role === "reviewer" && !opts.retryId && run.members.some((m) =>
      m.role === "reviewer" && m.paused === "capacity" &&
      !["archived", "deleted"].includes(m.state) && m.providerId === providerId))
      throw new Error(
        "The final reviewer reached its provider limit. Resume it after the reset or choose another reviewer provider.",
      );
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
    delete m.paused;
    m.detail = "";
    m.execution = execution;
    m.providerId = providerId;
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
        if (capacityText(member.detail)) member.paused = "capacity";
        record(fresh, "Could not start " + role + " · " + member.detail);
        this.store.save(fresh);
      }
      throw error;
    }
    return m.id;
  }

  private workerSlots(run: Run, providerId: string | undefined, worker?: Member) {
    let slots = run.maxCollectors;
    for (const member of run.members) {
      if (!member.paused || ["archived", "deleted"].includes(member.state)) continue;
      if ((member.providerId ?? member.execution?.providerId) !== providerId) continue;
      // An explicitly resumed worker can keep taking tickets. Other members
      // on the exhausted provider stay parked until the researcher resumes them.
      if (member.paused === "capacity" && !worker?.resumedAt) return 0;
      if (member.role === "collector" && member.paused === "manual") slots--;
    }
    return slots;
  }

  dispatch(runId: string) {
    return this.serial(runId, async () => {
      if (this.reconciling) return;
      const run = this.store.get(runId);
      if (run.status !== "open" || run.paused) return;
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
          !m.paused &&
          !heldBy(run, m.id),
      );
      for (const m of idle) {
        if (needed <= 0 || busy >= run.maxCollectors) break;
        if (busy >= this.workerSlots(this.store.get(runId), m.providerId, m)) continue;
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
        // Replacing a worker on an exhausted provider would start a retry loop.
        const fresh = this.store.get(runId);
        const provider =
          this.executionFor(fresh, "collector")?.providerId ??
          fresh.members.find((m) => m.role === "lead")?.providerId;
        if (busy >= this.workerSlots(fresh, provider)) break;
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
    if (gone(m) || m.paused) return false;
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
      if (!member.paused && member.state === "pending") member.state = previous;
      const capacity = capacityText(messageOf(error));
      if (capacity && !member.paused) {
        this.pauseMember(fresh, member, "capacity", capacity);
        await this.interrupt(runId, memberId);
        return false;
      }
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
    if (await this.checkManualStop(threadId)) return;
    const capacity = capacityText(lastText);
    if (capacity) return this.capacityReached(threadId, capacity);
    await this.serial(runId, async () => {
      const run = this.store.get(runId),
        m = run.members.find((m) => m.threadId === threadId);
      if (!m || m.paused) return;
      if (m.role === "reviewer") return this.abandonReview(run, m, lastText);
      if (m.role !== "collector") return;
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
  private membership(threadId: string) {
    const id = this.store.forThread(threadId);
    if (!id) return null;
    const run = this.store.get(id);
    const member = run.members.find((m) => m.threadId === threadId);
    return member ? { run, member } : null;
  }

  async capacityReached(threadId: string, detail: string) {
    const who = this.membership(threadId);
    if (!who || gone(who.member) || who.member.paused === "capacity") return;
    this.pauseMember(who.run, who.member, "capacity", detail);
    try {
      await this.interrupt(who.run.id, who.member.id);
    } finally {
      await this.dispatch(who.run.id);
    }
  }

  async checkCapacity(threadId: string, signal?: AbortSignal) {
    const who = this.membership(threadId);
    if (!who || who.member.paused || gone(who.member)) return;
    const timeout = AbortSignal.timeout(10_000);
    const detail = await readCapacity(this.bb, threadId, signal ? AbortSignal.any([signal, timeout]) : timeout);
    if (!detail || signal?.aborted) return;
    if (this.membership(threadId)?.member.resumedAt !== who.member.resumedAt) return;
    await this.capacityReached(threadId, detail);
  }

  async checkManualStop(threadId: string, signal?: AbortSignal): Promise<boolean> {
    const before = this.membership(threadId);
    if (!before || gone(before.member)) return false;
    if (before.member.paused) return true;
    const [latest] = await this.bb.sdk.threads.events.list({
      threadId,
      types: ["system/thread/interrupted", "client/turn/requested", "turn/started"],
      order: "desc",
      limit: "1",
      signal: signal ?? AbortSignal.timeout(10_000),
    });
    if (
      latest?.type !== "system/thread/interrupted" ||
      latest.data.reason !== "manual-stop" ||
      signal?.aborted
    ) return false;
    // A direction can resume the member before BB has dispatched its turn.
    // A reload or delayed idle event must not reapply the old interruption.
    const who = this.membership(threadId);
    if (!who || gone(who.member)) return false;
    if (who.member.paused) return true;
    if (
      who.member.observedAt !== before.member.observedAt ||
      latest.createdAt < (who.member.resumedAt ?? 0)
    ) return false;
    this.pauseMember(who.run, who.member, "manual", "Paused by researcher.");
    await this.cancelAutomaticWakes(threadId);
    return true;
  }

  async cancelAutomaticWake(entry: QueuedMessage) {
    if (entry.payload.kind !== "retry" && !entry.systemNotice?.kind.startsWith("child-")) return;
    const { threadId, id: queuedMessageId } = entry;
    if (!this.membership(threadId)?.member.paused) return;
    // Queue deletion has no SDK signal parameter. Bound our wait so the
    // researcher can retry Stop even if the host never acknowledges deletion.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Retry cancellation timed out.")), 10_000);
        }),
      ]);
    } catch (error) {
      // Stop and the queue listener may observe the same retry.
      if ((error as {status?: number})?.status !== 404) throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async cancelAutomaticWakes(threadId: string) {
    const rows = await this.bb.sdk.threads.queue.list({
      threadId, signal: AbortSignal.timeout(10_000),
    });
    await Promise.all(rows.map((row) => this.cancelAutomaticWake(row)));
  }

  async failed(threadId: string, reason: string) {
    const detail = capacityText(reason);
    if (detail) return this.capacityReached(threadId, detail);
    try {
      await this.checkCapacity(threadId);
    } catch (error) {
      // A failed history read must still release the ticket, without sending
      // the errored worker more work before its failure can be classified.
      await this.ended(threadId, reason, false);
      throw error;
    }
    await this.ended(threadId, reason);
  }

  // A member's thread failed, was archived, or was deleted.
  async ended(threadId: string, reason: string, dispatch = true) {
    const runId = this.store.forThread(threadId);
    if (!runId) return;
    await this.serial(runId, async () => {
      const run = this.store.get(runId),
        m = run.members.find((m) => m.threadId === threadId);
      if (!m) return;
      if (m.role === "reviewer") return this.abandonReview(run, m, reason);
      if (release(run, m.id, reason)) this.store.save(run);
    });
    if (dispatch) await this.dispatch(runId);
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
    return true;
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
    const previous = findLast(
      fresh.members,
      (m) => m.role === "reviewer" && !m.paused && !gone(m) && same(m.execution, pick.execution),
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
    const reviewer = target(saved, memberId);
    if (reviewer.paused) {
      this.abandonReview(saved, reviewer, reviewer.detail);
      throw new Error("The final reviewer paused. " + reviewer.detail);
    }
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
      return false;
    if (thread.updatedAt < m.observedAt) return false;
    if (m.paused) detail = undefined;
    const state = thread.deletedAt
      ? "deleted"
      : thread.archivedAt
        ? "archived"
        : thread.status;
    if (
      m.state === state &&
      m.threadId === thread.id &&
      m.providerId === thread.providerId &&
      (!detail || detail === m.detail)
    )
      return true;
    m.threadId = thread.id;
    m.providerId = thread.providerId;
    m.observedAt = thread.updatedAt;
    if (m.state !== state)
      record(run, workerName(run, m) + " · " + state);
    m.state = state;
    if (detail) m.detail = detail.slice(0, 1800);
    this.store.save(run);
    return true;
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
    if (this.interrupts.has(memberId))
      throw new Error("BB is still processing the stop request. Try again once it finishes.");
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
      previousPause = m.paused,
      previousResume = m.resumedAt,
      previousDetail = m.detail,
      previousStatus = run.status;
    if (waking) m.state = "pending";
    // A direction to the lead reopens a published investigation.
    if (run.status === "published") run.status = "open";
    if (m.paused) {
      m.resumedAt = Date.now();
      m.detail = "";
      delete m.paused;
    }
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
      if (!member.paused && previousPause) {
        member.paused = previousPause;
        member.resumedAt = previousResume;
        member.detail = previousDetail;
      }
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
  // Commit the assignment cleanup before waiting for BB's interrupt. An
  // unreachable worker cannot claim another ticket, including after reload.
  pauseMember(
    run: Run,
    m: Member,
    reason: NonNullable<Member["paused"]>,
    detail: string,
  ) {
    if (m.paused === "capacity" && reason === "manual") return;
    if (m.paused !== reason) record(run, workerName(run, m) + " · " + detail);
    m.paused = reason;
    m.detail = detail.slice(0, 1800);
    release(run, m.id, detail);
    if (m.role === "reviewer" && this.abandonReview(run, m, detail)) return;
    this.store.save(run);
  }
  async interrupt(runId: string, memberId: string) {
    const m = target(this.store.get(runId), memberId);
    if (!m.threadId) throw new Error("This assignment has no thread yet.");
    const existing = this.interrupts.get(memberId);
    if (existing) return existing;
    const threadId = m.threadId;
    const attempt = (async () => {
      const [stopped, cancelled] = await Promise.allSettled([
        this.bb.sdk.threads.stop({
          threadId,
          signal: AbortSignal.timeout(30_000),
        }),
        this.cancelAutomaticWakes(threadId),
      ]);
      if (stopped.status === "rejected")
        throw new Error(
          "Assignment paused. BB could not confirm the thread stopped. Try Stop again. " +
            messageOf(stopped.reason),
        );
      // Use BB's stop response directly. A second get could fail after a
      // successful stop or report an older view than a lifecycle event.
      const run = this.store.get(runId),
        member = target(run, memberId);
      if (
        member.paused &&
        member.observedAt === m.observedAt &&
        member.state !== "archived" &&
        member.state !== "deleted"
      ) {
        member.state = stopped.value.status;
        this.store.save(run);
      }
      if (cancelled.status === "rejected")
        throw new Error(
          "Assignment paused. BB could not clear queued retries. Try Stop again. " +
            messageOf(cancelled.reason),
        );
      return stopped.value.status;
    })();
    this.interrupts.set(memberId, attempt);
    try {
      return await attempt;
    } finally {
      this.interrupts.delete(memberId);
    }
  }
  async stop(runId: string, memberId: string) {
    const run = this.store.get(runId);
    const m = target(run, memberId);
    if (!m.threadId) throw new Error("This assignment has no thread yet.");
    if (m.state === "archived" || m.state === "deleted")
      throw new Error("This thread is unavailable.");
    this.pauseMember(run, m, "manual", "Paused by researcher.");
    try {
      return await this.interrupt(runId, memberId);
    } finally {
      void this.dispatch(runId).catch((e) =>
        this.bb.log.warn("Board dispatch failed: " + messageOf(e)),
      );
    }
  }
  // Pause the whole investigation: every thread stops, held tickets return to
  // the backlog, and no worker is woken or started until the researcher resumes.
  async pauseRun(runId: string) {
    const run = this.store.get(runId);
    if (run.status === "published")
      throw new Error("This investigation is already published.");
    const members = run.members.filter(
      (m) => m.threadId && m.state !== "archived" && m.state !== "deleted",
    );
    if (!run.paused) record(run, "Investigation paused by researcher");
    run.paused = true;
    for (const m of members)
      if (!m.paused) this.pauseMember(run, m, "manual", "Paused by researcher.");
    this.store.save(run);
    const results = await Promise.allSettled(
      members.map((m) =>
        WORKING.includes(m.state) || m.state === "error"
          ? this.interrupt(runId, m.id)
          : this.cancelAutomaticWakes(m.threadId!),
      ),
    );
    const failure = results.find((r) => r.status === "rejected");
    if (failure)
      throw new Error(
        "Investigation paused. BB could not confirm every thread stopped. Choose Pause again to retry. " +
          messageOf(failure.reason),
      );
    return "paused";
  }

  // Resume a paused investigation, or restart one that stalled (every
  // thread idle or parked on a provider limit while work remains).
  async resumeRun(runId: string) {
    const run = this.store.get(runId);
    if (run.status === "published")
      throw new Error("This investigation is published. Send the lead a direction to reopen it.");
    if (run.members.some((m) => this.interrupts.has(m.id)))
      throw new Error("BB is still stopping a thread. Try again once it finishes.");
    const stalled = !run.members.some(active);
    const verb = run.paused ? "resumed" : "restarted";
    record(run, run.paused ? "Investigation resumed by researcher" : "Investigation restarted by researcher");
    run.paused = false;
    const now = Date.now();
    const lead = run.members.find((m) => m.role === "lead");
    const leadPaused = Boolean(lead?.paused);
    for (const m of run.members) {
      if (!m.paused || m.role === "lead") continue;
      // Workers wait idle for dispatch; a reviewer is reused by the next round.
      delete m.paused;
      m.resumedAt = now;
      m.detail = "";
    }
    this.store.save(run);
    try {
      await this.restartThreads(run, verb, leadPaused, stalled);
    } finally {
      // Workers resume even if BB could not deliver the lead's prompt.
      await this.dispatch(runId);
    }
    return verb;
  }
  private async restartThreads(run: Run, verb: string, leadPaused: boolean, stalled: boolean) {
    const runId = run.id;
    const lead = run.members.find((m) => m.role === "lead");
    if (lead && !lead.threadId && lead.state === "failed") {
      await this.retry(runId, lead.id);
      return;
    }
    const pending = findLast(run.reviews, (r) => !r.completedAt);
    const reviewer = pending?.memberId ? run.members.find((m) => m.id === pending.memberId) : undefined;
    if (run.status === "review" && reviewer && !gone(reviewer) && !active(reviewer)) {
      await this.steer(runId, reviewer.id,
        "The researcher restarted the final review. Continue verifying the draft with research_status and call research_review_submit.");
    } else if (lead?.threadId && !gone(lead) && (leadPaused || (stalled && !active(lead)))) {
      await this.steer(runId, lead.id,
        "The researcher " + verb + " this investigation. " +
          "Call research_status, then continue: review tickets waiting in Review, plan tickets for any remaining gaps, " +
          "or call research_publish once every ticket is done or cancelled. Workers pick up backlog tickets automatically.");
    }
  }

  async reconcile(signal: AbortSignal) {
    this.reconciling = true;
    try {
      await this.recoverThreads(signal);
    } finally {
      this.reconciling = false;
    }
    for (const r of this.store.list())
      if (r.status === "open" && !signal.aborted)
        await this.dispatch(r.id);
  }

  private async recoverThreads(signal: AbortSignal) {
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
          if (t.archivedAt || t.deletedAt) continue;
          const who = this.membership(t.id);
          if (!who) continue;
          try {
            if (who.member.paused) {
              if (["active", "pending", "starting", "stopping", "error"].includes(t.status))
                await this.interrupt(who.run.id, who.member.id);
              else await this.cancelAutomaticWakes(t.id);
            } else if (who.run.status !== "published" || t.status !== "idle") {
              if (!await this.checkManualStop(t.id, signal))
                await this.checkCapacity(t.id, signal);
            }
          } catch (error) {
            signal.throwIfAborted();
            this.bb.log.warn("Could not reconcile thread " + t.id + ": " + messageOf(error));
          }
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
  }
}
