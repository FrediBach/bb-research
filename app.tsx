import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import {
  definePluginApp,
  experimental_ImageLightbox as ImageLightbox,
  experimental_ProviderModelPicker as ProviderModelPicker,
  experimental_useRpcQuery as useQuery,
  useBbContext,
  useBbNavigate,
  useRpc,
  UrlLink,
} from "@get-bb/plugin-sdk/app";
import {
  sourceTitle,
  contract,
  labOf,
  memberLabel,
  memberStatus,
  type Execution,
  type Team,
  type Run,
  type Member,
  type Source,
  type SavedImage,
  type ImageCandidate,
} from "./contract";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import { Input } from "./components/ui/input";
import { cn } from "./lib/utils";
import {
  BoardDirective,
  BoardPanel,
  ExecutionBadge,
  ReviewCard,
  ReviewDirective,
  StagehandDirective,
  ThreadHeaderRow,
  TicketDirective,
  useBoard,
  useHttp,
} from "./kanban";
import {
  providersOf,
  ResearchWidget,
  RunControls,
  UsagePanel,
  useTick,
} from "./widget";

const sections = [
  { id: "overview", title: "Overview", icon: "GridView" },
  { id: "sources", title: "Source library", icon: "Layers" },
  { id: "images", title: "Image gallery", icon: "GridView" },
  { id: "synthesis", title: "Synthesis", icon: "FileText" },
  { id: "activity", title: "Activity", icon: "Clock" },
];
const labelClass = "mb-2 block text-xs font-medium text-muted-foreground";
const controlClass =
  "w-full rounded-md border border-input bg-background px-2.5 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
const card = "rounded-xl border border-border bg-card p-4 md:p-5";
function useRuns() {
  return useQuery({ contract, method: "list", input: null });
}
function useRun(id: string) {
  return useQuery({
    contract,
    method: "run",
    input: { id },
    enabled: Boolean(id),
  });
}
function useMemberRun(threadId: string) {
  return useQuery({ contract, method: "membership", input: { threadId } });
}
function useRoute() {
  const nav = useBbNavigate();
  return (path = "") => nav.toPluginPanel("desk", { subPath: path });
}
function useAction() {
  const [pending, setPending] = useState(false),
    [error, setError] = useState("");
  async function act(fn: () => Promise<unknown>) {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  }
  return { pending, error, act };
}
function ErrorText({ text }: { text?: string | null }) {
  return text ? (
    <p role="alert" className="my-2 break-words text-sm text-destructive">
      {text}
    </p>
  ) : null;
}
function State({ state }: { state: string }) {
  const working = [
    "active",
    "pending",
    "starting",
    "launching",
    "review",
  ].includes(state);
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs text-muted-foreground">
      <span
        className={cn(
          "size-1.5 rounded-full bg-muted-foreground",
          working && "bg-emerald-500",
          ["failed", "error"].includes(state) && "bg-destructive",
        )}
      />
      {state === "open"
        ? "In progress"
        : state === "review"
          ? "Final review"
          : state.charAt(0).toUpperCase() + state.slice(1)}
    </span>
  );
}
function Row({
  icon,
  children,
  onClick,
  selected = false,
  end,
}: {
  icon: string;
  children: ReactNode;
  onClick: () => void;
  selected?: boolean;
  end?: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-current={selected ? "page" : undefined}
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-sm hover:bg-state-hover",
        selected && "bg-state-active font-medium",
      )}
    >
      <Icon name={icon} className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {end}
    </button>
  );
}
function Direct({ run, initial }: { run: Run; initial?: string }) {
  const rpc = useRpc<typeof contract>(),
    nav = useBbNavigate(),
    { pending, error, act } = useAction(),
    stop = useAction();
  const [choice, setChoice] = useState(initial || run.members[0]?.id || ""),
    [message, setMessage] = useState(""),
    [notice, setNotice] = useState("");
  const selected = run.members.find((m) => m.id === choice) || run.members[0];
  if (!selected) return null;
  const send = (e: FormEvent) => {
    e.preventDefault();
    void act(async () => {
      const delivery = await rpc.call("steer", {
        runId: run.id,
        memberId: selected.id,
        message: message.trim(),
      });
      setNotice(
        delivery === "queued" ? "Direction queued." : "Direction sent.",
      );
      setMessage("");
    });
  };
  const available =
    selected.threadId && !["deleted", "archived"].includes(selected.state);
  return (
    <div>
      <label className={labelClass}>
        Steer a thread
        <select
          aria-label="Thread to steer"
          className={cn(controlClass, "mt-2")}
          value={selected.id}
          onChange={(e) => {
            setChoice(e.target.value);
            setNotice("");
          }}
        >
          {run.members.map((m) => (
            <option key={m.id} value={m.id}>
              {memberLabel(run.members, m)}
            </option>
          ))}
        </select>
      </label>
      {selected.paused && available && (
        <p className="mb-2 text-xs text-muted-foreground">
          {memberStatus(selected)}. Send a direction to resume.
        </p>
      )}
      <form onSubmit={send} className="space-y-2">
        <textarea
          aria-label="Research direction"
          value={message}
          maxLength={4000}
          rows={3}
          className={controlClass}
          placeholder="What should this thread focus on?"
          onChange={(e) => {
            setMessage(e.target.value);
            setNotice("");
          }}
        />
        <div className="flex flex-wrap gap-1">
          {[
            "Check primary sources",
            "Collect visual examples",
            "Investigate contradictions",
            "Summarize gaps",
          ].map((s) => (
            <button
              type="button"
              key={s}
              onClick={() => {
                setMessage(s + ".");
                setNotice("");
              }}
              className="rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground"
            >
              {s}
            </button>
          ))}
        </div>
        <Button
          size="sm"
          type="submit"
          className="w-full"
          disabled={pending || stop.pending || !available || !message.trim()}
        >
          <Icon name="Sent" />
          Send direction
        </Button>
      </form>
      <div className="mt-2 flex flex-wrap gap-1">
        {selected.threadId && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => nav.toThread(selected.threadId!)}
          >
            Open thread <Icon name="ArrowUpRight" />
          </Button>
        )}
        {available && (
          <Button
            variant="ghost"
            size="sm"
            disabled={stop.pending}
            onClick={() =>
              void stop.act(async () => {
                setNotice("");
                const state = await rpc.call("stop", {
                  runId: run.id,
                  memberId: selected.id,
                });
                setNotice(
                  state === "stopping"
                    ? "Assignment paused. BB is still stopping the thread. You can retry Stop."
                    : "Assignment paused. BB thread status · " + state,
                );
              })
            }
          >
            Stop
          </Button>
        )}
        {!selected.threadId && selected.state === "failed" && (
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() =>
              void act(() =>
                rpc.call("retry", { runId: run.id, memberId: selected.id }),
              )
            }
          >
            Retry launch
          </Button>
        )}
      </div>
      {notice && (
        <p role="status" className="mt-1 text-xs text-muted-foreground">
          {notice}
        </p>
      )}
      <ErrorText text={stop.error || error} />
    </div>
  );
}
function Sidebar({ subPath }: { subPath: string }) {
  const [id, section = "overview"] = subPath.split("/"),
    route = useRoute(),
    runs = useRuns(),
    current = useRun(id === "new" ? "" : id);
  const [search, setSearch] = useState("");
  const run = current.data;
  return (
    <aside className="h-full overflow-y-auto px-3 pb-6 pt-3">
      <div className="mb-4 flex items-center justify-between">
        <span className="text-sm font-semibold">Investigations</span>
        <Button
          size="icon"
          variant="ghost"
          aria-label="New investigation"
          className="size-7"
          onClick={() => route("new")}
        >
          <Icon name="Plus" />
        </Button>
      </div>
      <Input
        type="search"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        aria-label="Find investigations"
        placeholder="Find an investigation…"
        className="mb-2 h-8"
      />
      <div className="max-h-60 overflow-y-auto">
        {runs.data
          ?.filter((r) => r.title.toLowerCase().includes(search.toLowerCase()))
          .map((r) => (
            <Row
              key={r.id}
              icon={r.status === "published" ? "FileText" : "FolderOpen"}
              selected={id === r.id}
              onClick={() => route(r.id)}
            >
              {r.title}
            </Row>
          ))}
      </div>
      {runs.data?.length === 0 && (
        <p className="px-1 py-2 text-xs text-muted-foreground">
          Your investigations will appear here.
        </p>
      )}
      <ErrorText text={runs.error?.message || current.error?.message} />
      {run && (
        <>
          <div className="my-4 border-t border-border" />
          <p className={labelClass}>This investigation</p>
          <nav aria-label="Investigation views">
            {sections.map((s) => (
              <Row
                key={s.id}
                icon={s.icon}
                selected={s.id === section}
                onClick={() => route(run.id + "/" + s.id)}
                end={
                  s.id === "sources" ? (
                    <span className="font-mono text-xs">{run.sourceCount}</span>
                  ) : s.id === "images" ? (
                    <span className="font-mono text-xs">
                      {run.sources.reduce(
                        (n, source) => n + (source.images?.length || 0),
                        0,
                      )}
                    </span>
                  ) : null
                }
              >
                {s.title}
              </Row>
            ))}
          </nav>
          <div className="my-4 border-t border-border" />
          <Direct run={run} key={run.id} />
        </>
      )}
    </aside>
  );
}
type Picked = { providerId: string; model: string; reasoningLevel: string; serviceTier?: string };
const asExecution = (v: Picked): Execution => ({
  providerId: v.providerId,
  model: v.model,
  reasoningLevel: v.reasoningLevel,
  ...(v.serviceTier && v.serviceTier !== "default"
    ? { serviceTier: v.serviceTier }
    : {}),
});
function Picker({
  value,
  onChange,
}: {
  value: Execution;
  onChange: (v: Execution) => void;
}) {
  return (
    <ProviderModelPicker
      value={{ ...value, serviceTier: value.serviceTier ?? "default" }}
      onChange={(v) => onChange(asExecution(v))}
    />
  );
}
type Preview = {
  execution: Execution | null;
  lab: string;
  leadLab: string;
  note: string;
};
function ReviewerPreview({
  preview,
  loading,
  error,
}: {
  preview?: Preview;
  loading: boolean;
  error?: string;
}) {
  if (loading)
    return (
      <p className="text-xs text-muted-foreground">
        Finding a reviewer from another lab…
      </p>
    );
  if (!preview) return <ErrorText text={error} />;
  const cross = preview.lab !== preview.leadLab && preview.lab !== "Unknown";
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <ExecutionBadge execution={preview.execution} />
      <span
        className={cn(
          cross
            ? "text-emerald-700 dark:text-emerald-300"
            : "text-amber-700 dark:text-amber-300",
        )}
      >
        {preview.note}
      </span>
    </div>
  );
}
function TeamFields({
  projectId,
  team,
  lead,
  leadLoading = false,
  onChange,
  leadEditable,
}: {
  projectId: string;
  team: Team;
  lead: Execution | null;
  leadLoading?: boolean;
  onChange: (team: Team) => void;
  leadEditable: boolean;
}) {
  const preview = useQuery({
    contract,
    method: "reviewer_preview",
    input: { projectId, lead },
    enabled: Boolean(projectId) && !team.reviewer && !leadLoading,
  });
  const row = "grid gap-1.5 sm:grid-cols-[7.5rem_1fr] sm:items-center";
  const none = !lead && !leadLoading;
  const reviewerSeed = preview.data?.execution ?? lead;
  return (
    <fieldset className="space-y-3">
      <legend className="mb-2 text-sm font-medium">Team</legend>
      <div className={row}>
        <span className="text-xs text-muted-foreground">Lead</span>
        {lead ? (
          leadEditable ? (
            <Picker
              value={lead}
              onChange={(v) => onChange({ ...team, lead: v })}
            />
          ) : (
            <ExecutionBadge execution={lead} className="w-fit" />
          )
        ) : (
          <span className="text-xs text-muted-foreground">
            {leadLoading
              ? "Loading available models…"
              : "No harness is available. Enable a provider in BB settings."}
          </span>
        )}
      </div>
      <div className={row}>
        <span className="text-xs text-muted-foreground">Workers</span>
        <div className="flex flex-wrap items-center gap-3">
          <label
            className={cn(
              "inline-flex items-center gap-1.5 text-xs",
              !lead && "opacity-60",
            )}
          >
            <input
              type="checkbox"
              checked={!team.worker}
              disabled={!team.worker && !lead}
              onChange={(e) =>
                onChange({ ...team, worker: e.target.checked ? null : lead })
              }
            />
            Same as lead
          </label>
          {team.worker ? (
            <Picker
              value={team.worker}
              onChange={(v) => onChange({ ...team, worker: v })}
            />
          ) : (
            lead && <ExecutionBadge execution={lead} />
          )}
        </div>
      </div>
      <div className={row}>
        <span className="text-xs text-muted-foreground">Final reviewer</span>
        <div className="space-y-2">
          <label
            className={cn(
              "inline-flex items-center gap-1.5 text-xs",
              !reviewerSeed && "opacity-60",
            )}
          >
            <input
              type="checkbox"
              checked={!team.reviewer}
              disabled={!team.reviewer && !reviewerSeed}
              onChange={(e) =>
                onChange({
                  ...team,
                  reviewer: e.target.checked ? null : reviewerSeed,
                })
              }
            />
            Automatic: strongest model from a different AI lab
          </label>
          {team.reviewer ? (
            <div className="flex flex-wrap items-center gap-2">
              <Picker
                value={team.reviewer}
                onChange={(v) => onChange({ ...team, reviewer: v })}
              />
              {lead &&
                labOf(team.reviewer.providerId, team.reviewer.model) ===
                  labOf(lead.providerId, lead.model) && (
                  <span className="text-xs text-amber-700 dark:text-amber-300">
                    Same lab as the lead: the review is not independent.
                  </span>
                )}
            </div>
          ) : none ? null : (
            <ReviewerPreview
              preview={preview.data}
              loading={leadLoading || preview.isLoading}
              error={preview.error?.message}
            />
          )}
        </div>
      </div>
    </fieldset>
  );
}
function NewRun() {
  const projects = useQuery({ contract, method: "projects", input: null }),
    rpc = useRpc<typeof contract>(),
    route = useRoute(),
    ctx = useBbContext();
  const [brief, setBrief] = useState(""),
    [project, setProject] = useState(""),
    [limit, setLimit] = useState(3),
    [team, setTeam] = useState<Team>({
      lead: null,
      worker: null,
      reviewer: null,
    }),
    { pending, error, act } = useAction();
  const chosen =
    project ||
    projects.data?.find((p) => p.id === ctx.projectId)?.id ||
    projects.data?.[0]?.id ||
    "";
  const defaults = useQuery({
    contract,
    method: "execution_defaults",
    input: { projectId: chosen },
    enabled: Boolean(chosen),
  });
  const lead = team.lead ?? defaults.data ?? null;
  return (
    <section className="mx-auto w-full max-w-2xl py-6 md:py-14">
      <Icon name="Explore" className="mb-5 size-8 text-muted-foreground" />
      <h1 className="mb-2 font-serif text-3xl font-medium tracking-tight">
        New investigation
      </h1>
      <p className="mb-6 text-sm text-muted-foreground">
        The lead plans tickets on a Kanban board. Workers pull them, research
        with Stagehand and hand results back for review. A model from another
        AI lab reviews the synthesis before it is published to your vault.
      </p>
      <form
        className={cn(card, "space-y-5")}
        onSubmit={(e) => {
          e.preventDefault();
          void act(async () => {
            const id = await rpc.call("start", {
              brief,
              projectId: chosen,
              maxCollectors: limit,
              team: { ...team, lead },
            });
            route(id);
          });
        }}
      >
        <label className="block text-sm font-medium">
          Research brief
          <textarea
            required
            rows={5}
            maxLength={4000}
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
            className={cn(controlClass, "mt-2")}
            placeholder="What do you want to understand? Include scope, starting sources, or an evidence standard."
          />
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-sm">
            BB project
            <select
              className={cn(controlClass, "mt-1")}
              value={chosen}
              onChange={(e) => {
                setProject(e.target.value);
                setTeam({ lead: null, worker: null, reviewer: null });
              }}
            >
              {projects.data?.map((p) => (
                <option value={p.id} key={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm">
            Parallel workers
            <select
              className={cn(controlClass, "mt-1")}
              value={limit}
              onChange={(e) => setLimit(Number(e.target.value))}
            >
              {[1, 2, 3, 4, 6, 8, 12].map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
        </div>
        {chosen && (
          <TeamFields
            projectId={chosen}
            team={team}
            lead={lead}
            leadLoading={!team.lead && defaults.isLoading}
            onChange={setTeam}
            leadEditable
          />
        )}
        <ErrorText text={error || projects.error?.message} />
        <Button
          disabled={pending || !brief.trim() || !chosen || defaults.isLoading}
          type="submit"
        >
          <Icon name="Play" />
          {pending ? "Starting lead…" : "Start investigation"}
        </Button>
      </form>
    </section>
  );
}
function TeamCard({ run }: { run: Run }) {
  const rpc = useRpc<typeof contract>(),
    { pending, error, act } = useAction(),
    [team, setTeam] = useState<Team>(run.team),
    [notice, setNotice] = useState("");
  useEffect(() => setTeam(run.team), [run.team]);
  const lead =
    run.team.lead ??
    run.members.find((m) => m.role === "lead")?.execution ??
    null;
  const dirty = JSON.stringify(team) !== JSON.stringify(run.team);
  return (
    <section className={card}>
      <h2 className="mb-3 text-base font-semibold">Team</h2>
      <TeamFields
        projectId={run.projectId}
        team={team}
        lead={lead}
        onChange={(t) => {
          setTeam(t);
          setNotice("");
        }}
        leadEditable={false}
      />
      {dirty && (
        <Button
          size="sm"
          className="mt-3"
          disabled={pending}
          onClick={() =>
            void act(async () => {
              await rpc.call("configure", { runId: run.id, team });
              setNotice("Applies to workers and reviewers started from now on.");
            })
          }
        >
          Save team
        </Button>
      )}
      {notice && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          {notice}
        </p>
      )}
      <ErrorText text={error} />
    </section>
  );
}
function BoardCard({ run }: { run: Run }) {
  const board = useBoard(run.id),
    rpc = useRpc<typeof contract>(),
    [task, setTask] = useState(""),
    { pending, error, act } = useAction();
  return (
    <section className={card}>
      <h2 className="mb-3 text-base font-semibold">Board</h2>
      {board.data && <BoardPanel board={board.data} feed={10} />}
      {run.status === "open" && (
        <form
          className="mt-3 flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void act(async () => {
              await rpc.call("assign", { runId: run.id, task });
              setTask("");
            });
          }}
        >
          <Input
            className="min-w-36 flex-1"
            aria-label="New ticket"
            placeholder="Add a ticket to the backlog…"
            maxLength={4000}
            value={task}
            onChange={(e) => setTask(e.target.value)}
          />
          <Button
            type="submit"
            variant="outline"
            disabled={pending || !task.trim() || !run.members[0]?.threadId}
          >
            <Icon name="Plus" />
            Add ticket
          </Button>
        </form>
      )}
      <ErrorText text={error || board.error?.message} />
    </section>
  );
}
function Assignments({ run }: { run: Run }) {
  const nav = useBbNavigate();
  return (
    <section className={card}>
      <h2 className="mb-3 text-base font-semibold">Research threads</h2>
      <div className="divide-y divide-border">
        {run.members.map((m) => (
          <div key={m.id} className="py-3">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Icon
                  name={m.role === "collector" ? "GitBranch" : "Explore"}
                  className="size-4 shrink-0"
                />
                <button
                  disabled={!m.threadId}
                  onClick={() => nav.toThread(m.threadId!)}
                  className="text-left text-sm font-medium hover:underline"
                >
                  {m.role === "lead"
                    ? "Research lead"
                    : memberLabel(run.members, m)}
                </button>
                <ExecutionBadge execution={m.execution} />
              </div>
              <State state={memberStatus(m)} />
            </div>
            {m.detail && (
              <details className="ml-6 mt-1 text-xs text-muted-foreground">
                <summary className="cursor-pointer">Latest update</summary>
                <p className="mt-2 whitespace-pre-line">{m.detail}</p>
              </details>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
function ImageGrid({
  entries,
}: {
  entries: { source: Source; image: SavedImage }[];
}) {
  const [open, setOpen] = useState<SavedImage | null>(null);
  const http = useHttp();
  const imageUrl = (digest: string) => http + "/image?id=" + digest;
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {entries.map(({ source, image }) => (
          <figure
            key={source.id + image.digest}
            className="overflow-hidden rounded-lg border border-border bg-card"
          >
            <button
              type="button"
              className="block w-full bg-muted/40 p-3"
              aria-label={"Enlarge " + image.caption}
              onClick={() => setOpen(image)}
            >
              <img
                src={imageUrl(image.digest)}
                alt={image.caption}
                loading="lazy"
                className="h-52 w-full object-contain"
              />
            </button>
            <figcaption className="space-y-1 p-3 text-sm">
              <p className="font-medium">{image.caption}</p>
              <UrlLink href={source.url} className="underline">
                {sourceTitle(source)}
              </UrlLink>
              {image.credit && (
                <p className="text-xs text-muted-foreground">{image.credit}</p>
              )}
              {image.rights && (
                <p className="text-xs text-muted-foreground">{image.rights}</p>
              )}
            </figcaption>
          </figure>
        ))}
      </div>
      {open && (
        <ImageLightbox
          isOpen
          title={open.caption}
          imageAlt={open.caption}
          imageSrc={imageUrl(open.digest)}
          onClose={() => setOpen(null)}
        />
      )}
    </>
  );
}
function Gallery({ run }: { run: Run }) {
  const [query, setQuery] = useState("");
  const entries = run.sources.flatMap((source) =>
    (source.images ?? []).map((image) => ({ source, image })),
  );
  const filtered = entries.filter(({ source, image }) =>
    [
      sourceTitle(source),
      image.caption,
      image.credit,
      image.rights,
      ...source.notes.flatMap((n) => n.tags),
    ]
      .join(" ")
      .toLowerCase()
      .includes(query.toLowerCase()),
  );
  if (!entries.length)
    return (
      <p className={card}>
        Open a source in the Source library and choose Find images, or ask a
        collector to gather visual examples.
      </p>
    );
  return (
    <section>
      <Input
        type="search"
        aria-label="Search images"
        placeholder="Search captions, sources, credits, or tags…"
        className="mb-4"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {filtered.length ? (
        <ImageGrid entries={filtered} />
      ) : (
        <p>No matching images.</p>
      )}
    </section>
  );
}
function SourceImages({ runId, source }: { runId: string; source: Source }) {
  const rpc = useRpc<typeof contract>(),
    { pending, error, act } = useAction();
  const [candidates, setCandidates] = useState<ImageCandidate[] | null>(null),
    [url, setUrl] = useState(""),
    [caption, setCaption] = useState(""),
    [credit, setCredit] = useState(""),
    [rights, setRights] = useState(""),
    [notice, setNotice] = useState("");
  function select(candidate?: ImageCandidate) {
    setUrl(candidate?.url || "");
    setCaption(candidate?.description || "");
    setCredit("");
    setRights("");
    setNotice("");
  }
  return (
    <section className="space-y-2">
      {source.images?.length ? (
        <ImageGrid
          entries={source.images.map((image) => ({ source, image }))}
        />
      ) : null}
      <Button
        size="sm"
        variant="outline"
        disabled={pending}
        onClick={() =>
          void act(async () => {
            const found = await rpc.call("discover_images", {
              runId,
              sourceId: source.id,
            });
            setCandidates(found);
            select(found[0]);
          })
        }
      >
        {pending ? "Working…" : "Find images"}
      </Button>
      {candidates?.length === 0 && (
        <p>No supported images found on this page.</p>
      )}
      {candidates && candidates.length > 0 && (
        <form
          className="grid gap-2 rounded-md border border-border p-3"
          onSubmit={(e) => {
            e.preventDefault();
            void act(async () => {
              await rpc.call("save_image", {
                runId,
                sourceId: source.id,
                url,
                caption,
                credit,
                rights,
              });
              setNotice("Saved to the image gallery.");
            });
          }}
        >
          <label>
            Page image
            <select
              className={controlClass}
              value={url}
              onChange={(e) =>
                select(candidates.find((c) => c.url === e.target.value))
              }
            >
              {candidates.map((c) => (
                <option key={c.url} value={c.url}>
                  {c.description || new URL(c.url).pathname.split("/").pop()}
                </option>
              ))}
            </select>
          </label>
          {url && (
            <UrlLink href={url} className="underline">
              View original image
            </UrlLink>
          )}
          <Input
            aria-label="Image caption"
            placeholder="Caption"
            maxLength={600}
            value={caption}
            onChange={(e) => setCaption(e.target.value)}
            required
          />
          <Input
            aria-label="Image credit"
            placeholder="Artist or credit, as stated"
            maxLength={400}
            value={credit}
            onChange={(e) => setCredit(e.target.value)}
          />
          <Input
            aria-label="Image rights"
            placeholder="Rights or license, if stated"
            maxLength={400}
            value={rights}
            onChange={(e) => setRights(e.target.value)}
          />
          <Button
            size="sm"
            type="submit"
            disabled={
              pending ||
              !caption.trim() ||
              source.images?.some((i) => i.url === url)
            }
          >
            Save image
          </Button>
        </form>
      )}
      {notice && <p role="status">{notice}</p>}
      <ErrorText text={error} />
    </section>
  );
}
function Sources({ run, focus }: { run: Run; focus?: string }) {
  const [filter, setFilter] = useState("");
  const list = run.sources.filter((s) =>
    (
      sourceTitle(s) +
      " " +
      s.url +
      " " +
      s.excerpt +
      " " +
      s.notes
        .map((n) => [n.summary, n.limitation, ...n.tags].join(" "))
        .join(" ")
    )
      .toLowerCase()
      .includes(filter.toLowerCase()),
  );
  const ordered = focus
    ? [...list].sort((a, b) => Number(b.id === focus) - Number(a.id === focus))
    : list;
  return (
    <section>
      <Input
        type="search"
        placeholder="Search titles, findings, domains, or tags…"
        aria-label="Search source library"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        className="mb-3"
      />
      <div className="space-y-2">
        {ordered.map((s) => (
          <details
            key={s.id}
            open={s.id === focus || undefined}
            className={card}
          >
            <summary className="cursor-pointer text-sm font-semibold">
              {sourceTitle(s)}
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                {new URL(s.url).hostname}
              </span>
            </summary>
            <div className="mt-3 space-y-3 text-sm">
              <UrlLink href={s.url} className="break-all underline">
                {s.url}
              </UrlLink>
              <p className="text-xs text-muted-foreground">
                Captured {new Date(s.capturedAt).toLocaleString()}
              </p>
              {s.notes.map((n, i) => (
                <div
                  key={i}
                  className="space-y-1 border-l-2 border-border pl-3"
                >
                  <p>{n.summary}</p>
                  {n.limitation && (
                    <p className="text-muted-foreground">
                      Limitation · {n.limitation}
                    </p>
                  )}
                  {n.tags.map((t) => (
                    <button
                      key={t}
                      onClick={() => setFilter(t)}
                      className="mr-2 text-xs text-muted-foreground"
                    >
                      #{t}
                    </button>
                  ))}
                </div>
              ))}
              <SourceImages runId={run.id} source={s} />
              <blockquote className="text-xs text-muted-foreground">
                {s.excerpt}
              </blockquote>
            </div>
          </details>
        ))}
      </div>
      {!ordered.length && (
        <p className={card}>
          {filter
            ? "No sources match this search."
            : "Sources appear here as threads read pages with Stagehand."}
        </p>
      )}
    </section>
  );
}
function FinalReviews({ run }: { run: Run }) {
  const board = useBoard(run.reviews.length ? run.id : "");
  if (!board.data || !run.reviews.length) return null;
  return (
    <section className="space-y-2">
      {[...board.data.reviews].reverse().map((r) => (
        <ReviewCard key={r.round} board={board.data!} review={r} />
      ))}
    </section>
  );
}
function Synthesis({ run }: { run: Run }) {
  const route = useRoute(),
    rpc = useRpc<typeof contract>(),
    { pending, error, act } = useAction(),
    [notice, setNotice] = useState("");
  return (
    <div className="space-y-4">
      <article className={card}>
        <h2 className="mb-3 font-serif text-2xl">Synthesis</h2>
        {run.report ? (
          <>
            <p className="mb-4 text-sm leading-relaxed">
              {run.report.overview}
            </p>
            <ol className="list-decimal space-y-3 pl-5 text-sm">
              {run.report.findings.map((f, i) => (
                <li key={i}>
                  {f.claim}{" "}
                  <span>
                    {f.sourceIds.map((id) => {
                      const s = run.sources.find((s) => s.id === id);
                      return (
                        <button
                          className="mr-1 underline"
                          key={id}
                          onClick={() => route(run.id + "/sources/" + id)}
                        >
                          {s ? sourceTitle(s) : id}
                        </button>
                      );
                    })}
                  </span>
                </li>
              ))}
            </ol>
            {run.report.gaps.length > 0 && (
              <>
                <h3 className="mb-2 mt-5 font-semibold">Open questions</h3>
                <ul className="list-disc pl-5 text-sm">
                  {run.report.gaps.map((g, i) => (
                    <li key={i}>{g}</li>
                  ))}
                </ul>
              </>
            )}
          </>
        ) : run.draft ? (
          <>
            <p className="mb-2 text-xs font-medium uppercase tracking-wide text-violet-700 dark:text-violet-300">
              Draft with the final reviewer
            </p>
            <p className="text-sm leading-relaxed">{run.draft.overview}</p>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            The lead will publish findings here after the board is settled and
            an independent reviewer has approved them. The vault already
            contains the evidence collected so far.
          </p>
        )}
      </article>
      <FinalReviews run={run} />
      <section className={card}>
        <h2 className="mb-2 text-base font-semibold">Obsidian vault</h2>
        <p className="mb-2 text-sm">
          In Obsidian, choose “Open folder as vault” and select this folder on
          the BB server.
        </p>
        <code className="block select-all break-all rounded-md bg-muted p-2 text-xs">
          {run.vault}
        </code>
        <Button
          variant="outline"
          size="sm"
          className="mt-3"
          disabled={pending}
          onClick={() =>
            void act(async () => {
              await rpc.call("export", { runId: run.id });
              setNotice("Vault notes rebuilt.");
            })
          }
        >
          <Icon name="RotateCcw" />
          Rebuild vault
        </Button>
        <p role="status" className="mt-1 text-xs">
          {notice}
        </p>
        <ErrorText text={error || run.exportError} />
      </section>
    </div>
  );
}
function Activity({ run, short = false }: { run: Run; short?: boolean }) {
  const entries = (short ? run.log.slice(-5) : run.log).slice().reverse();
  return (
    <section className={card}>
      <h2 className="mb-3 text-base font-semibold">
        {short ? "Recent activity" : "Activity"}
      </h2>
      <ol className="space-y-3">
        {entries.map((e, i) => (
          <li key={i} className="grid grid-cols-[auto_1fr] gap-3 text-sm">
            <time
              dateTime={e.at}
              className="pt-0.5 font-mono text-xs text-muted-foreground"
              title={new Date(e.at).toLocaleString()}
            >
              {new Date(e.at).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
              })}
            </time>
            <span className="break-words">{e.text}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
function Overview({ run }: { run: Run }) {
  const now = useTick(15_000);
  const settled = run.tickets.filter((t) =>
    ["done", "cancelled"].includes(t.status),
  ).length;
  const open = run.status !== "published";
  return (
    <div className="space-y-4">
      {open && (
        <RunControls
          board={run}
          now={now}
          verbose
          className="rounded-xl border border-border px-3 py-2"
        />
      )}
      <div className="grid grid-cols-2 divide-border rounded-xl border border-border bg-muted/30 py-4 sm:grid-cols-4 sm:divide-x">
        {[
          [settled + "/" + run.tickets.length, "Tickets settled"],
          [run.collectorCount, "Workers"],
          [run.sourceCount, "Sources"],
          [
            run.sources.reduce((n, s) => n + s.notes.length, 0),
            "Evidence notes",
          ],
        ].map(([v, k]) => (
          <div key={k} className="px-3 py-1 md:px-5">
            <div className="font-mono text-2xl">{v}</div>
            <div className="text-xs text-muted-foreground">{k}</div>
          </div>
        ))}
      </div>
      <BoardCard run={run} />
      <TeamCard run={run} />
      {open && (
        <div className="rounded-xl border border-border">
          <UsagePanel
            providerIds={providersOf(run)}
            limited={
              new Set(
                run.members.flatMap((m) =>
                  m.paused === "capacity" && m.providerId ? [m.providerId] : [],
                ),
              )
            }
            now={now}
          />
        </div>
      )}
      <Assignments run={run} />
      <Activity run={run} short />
    </div>
  );
}
function Page({ subPath }: { subPath: string }) {
  const [id, section = "overview", focus] = subPath.split("/"),
    runs = useRuns(),
    result = useRun(id === "new" ? "" : id),
    route = useRoute();
  let body: ReactNode;
  if (id === "new" || (!id && runs.data?.length === 0)) body = <NewRun />;
  else if (!id)
    body = (
      <>
        <div className="mb-6 flex items-center justify-between">
          <h1 className="font-serif text-3xl">Investigations</h1>
          <Button onClick={() => route("new")}>
            <Icon name="Plus" />
            New investigation
          </Button>
        </div>
        {runs.data?.map((r) => (
          <button
            key={r.id}
            className={cn(
              card,
              "mb-2 flex w-full items-center justify-between gap-3 text-left hover:bg-state-hover",
            )}
            onClick={() => route(r.id)}
          >
            <div>
              <h2 className="font-medium">{r.title}</h2>
              <p className="mt-1 text-xs text-muted-foreground">
                {r.sourceCount} sources · {r.collectorCount} collectors
              </p>
            </div>
            <State state={r.status} />
          </button>
        ))}
      </>
    );
  else if (result.data) {
    const run = result.data;
    body = (
      <>
        <div className="mb-5 space-y-2">
          <State state={run.status} />
          <h1 className="break-words font-serif text-3xl font-medium tracking-tight">
            {run.title}
          </h1>
          {run.brief !== run.title && (
            <details className="text-sm text-muted-foreground">
              <summary className="cursor-pointer">Research brief</summary>
              <p className="mt-2 whitespace-pre-line break-words">
                {run.brief}
              </p>
            </details>
          )}
        </div>
        <ErrorText text={run.exportError} />
        {section === "sources" ? (
          <Sources key={id} run={run} focus={focus} />
        ) : section === "images" ? (
          <Gallery run={run} key={id} />
        ) : section === "synthesis" ? (
          <Synthesis key={id} run={run} />
        ) : section === "activity" ? (
          <Activity run={run} />
        ) : (
          <Overview key={id} run={run} />
        )}
      </>
    );
  } else
    body = (
      <p className="text-sm text-muted-foreground">
        {result.isLoading
          ? "Loading investigation…"
          : "Investigation unavailable."}
      </p>
    );
  return (
    <main className="h-full min-h-0 overflow-y-auto">
      <div className="mx-auto w-full max-w-4xl px-4 py-6 md:px-8 md:py-9">
        <ErrorText text={runs.error?.message || result.error?.message} />
        {body}
      </div>
    </main>
  );
}
function ThreadDesk({ threadId }: { threadId: string }) {
  const membership = useMemberRun(threadId),
    result = useRun(membership.data || ""),
    route = useRoute(),
    run = result.data;
  return (
    <div className="h-full space-y-4 overflow-y-auto p-4">
      <ErrorText text={membership.error?.message || result.error?.message} />
      {run && (
        <>
          <button
            className="text-left font-serif text-xl hover:underline"
            onClick={() => route(run.id)}
          >
            {run.title} ↗
          </button>
          <Direct
            key={threadId}
            run={run}
            initial={run.members.find((m) => m.threadId === threadId)?.id}
          />
          <BoardCard run={run} />
          <Assignments run={run} />
          <Activity run={run} short />
        </>
      )}
    </div>
  );
}
export default definePluginApp((app) => {
  // Live components the lead, workers and reviewer embed in their messages.
  app.slots.messageDirective({ id: "research-board", component: BoardDirective });
  app.slots.messageDirective({ id: "research-ticket", component: TicketDirective });
  app.slots.messageDirective({ id: "research-review", component: ReviewDirective });
  app.slots.messageDirective({ id: "stagehand", component: StagehandDirective });
  // Always-visible board strip (lead) or browser status (workers).
  app.slots.experimental_threadHeaderRow({
    id: "research-board",
    component: ThreadHeaderRow,
  });
  // Floating progress widget, visible on every route while research runs.
  app.slots.experimental_appOverlay({
    id: "research-progress",
    component: ResearchWidget,
  });
  app.slots.navPanel({
    id: "desk",
    title: "Research",
    path: "desk",
    icon: "Explore",
    component: Page,
    experimental_sidebar: Sidebar,
    experimental_useBadge: () => {
      const count =
        useRuns().data?.filter((r) => r.status === "open").length ?? 0;
      return count ? { count, label: count + " open investigations" } : null;
    },
  });
  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "fixed",
    id: "investigation",
    title: "Research",
    icon: "Explore",
    layout: "flush",
    component: ThreadDesk,
    useVisible: ({ threadId }) => Boolean(useMemberRun(threadId).data),
  });
});
