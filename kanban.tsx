import { useEffect, useState, type ReactNode } from "react";
import {
  experimental_ImageLightbox as ImageLightbox,
  experimental_ProviderIcon as ProviderIcon,
  experimental_usePluginId as usePluginId,
  experimental_useProviders as useProviders,
  experimental_useRpcQuery as useQuery,
  useBbNavigate,
  UrlLink,
  type PluginMessageDirectiveProps,
} from "@get-bb/plugin-sdk/app";
import {
  COLUMNS,
  contract,
  labOf,
  memberLabel,
  memberStatus,
  type Board,
  type Browse,
  type Execution,
  type Member,
  type Review,
  type Ticket,
  type TicketEvent,
  type TicketStatus,
} from "./contract";
import { cn } from "./lib/utils";

export function useBoard(id: string) {
  return useQuery({
    contract,
    method: "board",
    input: { id },
    enabled: Boolean(id),
  });
}
export function useMembership(threadId: string) {
  return useQuery({
    contract,
    method: "membership",
    input: { threadId },
    enabled: Boolean(threadId),
  });
}
export function useHttp() {
  return "/api/v1/plugins/" + usePluginId() + "/http";
}
// Full provider records carry the logo; an id-only record shows a generic glyph.
export function ProviderGlyph({ id, className }: { id: string; className?: string }) {
  const { providers } = useProviders();
  return (
    <ProviderIcon
      providerKind="agent"
      provider={providers.find((p) => p.id === id) ?? { id }}
      className={className}
    />
  );
}
// Re-render on a timer so durations and "2m ago" labels stay current.
function useNow(ms = 1000, enabled = true) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms, enabled]);
  return now;
}
function ago(at: string, now: number) {
  const s = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  if (s < 60) return s + "s";
  if (s < 3600) return Math.round(s / 60) + "m";
  return Math.round(s / 3600) + "h";
}
function duration(b: Browse, now: number) {
  const ms =
    (b.finishedAt ? Date.parse(b.finishedAt) : now) - Date.parse(b.startedAt);
  return ms < 10000 ? (ms / 1000).toFixed(1) + "s" : Math.round(ms / 1000) + "s";
}
const host = (url: string | null) => {
  try {
    return url ? new URL(url).hostname.replace(/^www\./, "") : "";
  } catch {
    return url ?? "";
  }
};

const TONE: Record<TicketStatus, { bar: string; dot: string; chip: string }> = {
  todo: {
    bar: "border-l-slate-400",
    dot: "bg-slate-400",
    chip: "bg-slate-500/10 text-slate-600 dark:text-slate-300",
  },
  doing: {
    bar: "border-l-sky-500",
    dot: "bg-sky-500",
    chip: "bg-sky-500/10 text-sky-700 dark:text-sky-300",
  },
  review: {
    bar: "border-l-violet-500",
    dot: "bg-violet-500",
    chip: "bg-violet-500/10 text-violet-700 dark:text-violet-300",
  },
  done: {
    bar: "border-l-emerald-500",
    dot: "bg-emerald-500",
    chip: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  },
  cancelled: {
    bar: "border-l-border",
    dot: "bg-muted-foreground/40",
    chip: "bg-muted text-muted-foreground",
  },
};
const GLYPH: Record<TicketEvent["kind"], string> = {
  created: "+",
  claimed: "▸",
  search: "⌕",
  read: "◧",
  note: "✎",
  image: "▣",
  submitted: "⇢",
  accepted: "✓",
  rework: "↺",
  "follow-up": "⤷",
  cancelled: "✕",
  released: "⤺",
  nudged: "!",
};
const EVENT_TONE: Partial<Record<TicketEvent["kind"], string>> = {
  submitted: "text-violet-600 dark:text-violet-300",
  accepted: "text-emerald-600 dark:text-emerald-300",
  "follow-up": "text-emerald-600 dark:text-emerald-300",
  rework: "text-amber-600 dark:text-amber-300",
  released: "text-amber-600 dark:text-amber-300",
  cancelled: "text-muted-foreground",
  search: "text-sky-600 dark:text-sky-300",
  read: "text-sky-600 dark:text-sky-300",
};

function Pulse({ className }: { className?: string }) {
  return (
    <span className={cn("relative inline-flex size-2 shrink-0", className)}>
      <span className="absolute inline-flex size-full animate-ping rounded-full bg-sky-400 opacity-60" />
      <span className="relative inline-flex size-2 rounded-full bg-sky-500" />
    </span>
  );
}
export function ExecutionBadge({
  execution,
  fallback = "BB default",
  className,
}: {
  execution: Execution | null;
  fallback?: string;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex min-w-0 items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground",
        className,
      )}
      title={
        execution
          ? execution.providerId +
            " · " +
            execution.model +
            " · effort " +
            execution.reasoningLevel +
            " · " +
            labOf(execution.providerId, execution.model)
          : fallback
      }
    >
      {execution ? (
        <>
          <ProviderGlyph id={execution.providerId} className="size-3 shrink-0" />
          <span className="truncate">{execution.model}</span>
          <span className="opacity-70">· {execution.reasoningLevel}</span>
        </>
      ) : (
        fallback
      )}
    </span>
  );
}
function WorkerChip({ board, member }: { board: Board; member: Member }) {
  const label = memberLabel(board.members, member);
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium"
      title={label + " · " + memberStatus(member)}
    >
      {member.execution && (
        <ProviderGlyph id={member.execution.providerId} className="size-3" />
      )}
      {label.replace("Worker ", "W")}
    </span>
  );
}
function latestBrowse(board: Board, ticket: Ticket) {
  for (let i = board.browsing.length - 1; i >= 0; i--)
    if (board.browsing[i].ticketId === ticket.id) return board.browsing[i];
  return null;
}
function browseLine(b: Browse) {
  if (b.status === "running")
    return b.kind === "search"
      ? "Searching “" + b.target + "”"
      : "Reading " + host(b.url);
  if (b.status === "failed") return "Failed · " + host(b.url || b.target);
  return b.kind === "search"
    ? b.results.length + " results for “" + b.target + "”"
    : "Read " + (b.title || host(b.url));
}

function TicketCard({
  board,
  ticket,
  open,
  onToggle,
}: {
  board: Board;
  ticket: Ticket;
  open?: boolean;
  onToggle?: () => void;
}) {
  const nav = useBbNavigate();
  const worker = ticket.memberId
    ? board.members.find((m) => m.id === ticket.memberId)
    : undefined;
  const browse = latestBrowse(board, ticket);
  const running = ticket.status === "doing" && browse?.status === "running";
  const last = ticket.events[ticket.events.length - 1];
  const sources = ticket.result?.sourceIds.length ?? 0;
  return (
    <div
      className={cn(
        "group rounded-md border border-l-[3px] border-border bg-background p-2 text-xs shadow-sm transition-shadow hover:shadow",
        TONE[ticket.status].bar,
        ticket.status === "cancelled" && "opacity-60",
        ticket.status === "doing" && "ring-1 ring-sky-500/20",
      )}
    >
      <button
        type="button"
        className="block w-full text-left"
        onClick={onToggle}
        aria-expanded={open}
      >
        <div className="mb-1 flex items-center gap-1.5">
          <span className="font-mono text-[10px] text-muted-foreground">
            {ticket.id}
          </span>
          {ticket.parentId && (
            <span className="text-[10px] text-muted-foreground">
              ⤷ {ticket.parentId}
            </span>
          )}
          <span className="flex-1" />
          {worker && <WorkerChip board={board} member={worker} />}
        </div>
        <p
          className={cn(
            "line-clamp-2 font-medium leading-snug",
            ticket.status === "cancelled" && "line-through",
          )}
        >
          {ticket.title}
        </p>
      </button>
      {ticket.status === "doing" && browse ? (
        <p className="mt-1.5 flex items-center gap-1.5 text-[11px] text-sky-700 dark:text-sky-300">
          {running ? <Pulse /> : <span className="text-[10px]">◧</span>}
          <span className="truncate">{browseLine(browse)}</span>
        </p>
      ) : last ? (
        <p
          className={cn(
            "mt-1.5 truncate text-[11px] text-muted-foreground",
            EVENT_TONE[last.kind],
          )}
        >
          {GLYPH[last.kind]} {last.text}
        </p>
      ) : null}
      {(sources > 0 || ticket.status === "review") && (
        <div className="mt-1 flex items-center gap-2 text-[10px] text-muted-foreground">
          {sources > 0 && <span>{sources} sources</span>}
          {ticket.status === "review" && (
            <span className="text-violet-600 dark:text-violet-300">
              awaiting lead review
            </span>
          )}
        </div>
      )}
      {open && (
        <div className="mt-2 space-y-2 border-t border-border pt-2">
          <p className="whitespace-pre-line text-muted-foreground">
            {ticket.description}
          </p>
          {ticket.result && (
            <div className="rounded bg-muted/60 p-2">
              <p className="mb-1 font-medium">Result</p>
              <p className="whitespace-pre-line">{ticket.result.summary}</p>
              {ticket.result.openQuestions.map((q, i) => (
                <p key={i} className="mt-1 text-muted-foreground">
                  ? {q}
                </p>
              ))}
            </div>
          )}
          {ticket.review && (
            <p>
              <span className="font-medium">Lead review · </span>
              {ticket.review}
            </p>
          )}
          <EventList board={board} events={ticket.events} />
          {worker?.threadId && (
            <button
              type="button"
              className="text-[11px] underline"
              onClick={() => nav.toThread(worker.threadId!)}
            >
              Open {memberLabel(board.members, worker)}’s thread ↗
            </button>
          )}
        </div>
      )}
    </div>
  );
}
function EventList({
  board,
  events,
  limit = 30,
}: {
  board: Board;
  events: (TicketEvent & { ticketId?: string })[];
  limit?: number;
}) {
  const now = useNow(15000);
  return (
    <ol className="space-y-1">
      {events
        .slice(-limit)
        .reverse()
        .map((e, i) => {
          const who = e.memberId
            ? board.members.find((m) => m.id === e.memberId)
            : undefined;
          return (
            <li
              key={i}
              className="grid grid-cols-[1rem_auto_1fr_auto] items-baseline gap-1.5 text-[11px]"
            >
              <span
                className={cn(
                  "text-center font-mono",
                  EVENT_TONE[e.kind] ?? "text-muted-foreground",
                )}
              >
                {GLYPH[e.kind]}
              </span>
              <span className="font-mono text-[10px] text-muted-foreground">
                {e.ticketId ?? ""}
              </span>
              <span className="min-w-0 truncate" title={e.text}>
                {who && (
                  <span className="font-medium">
                    {memberLabel(board.members, who)}{" "}
                  </span>
                )}
                {e.text}
              </span>
              <time
                className="text-[10px] tabular-nums text-muted-foreground"
                dateTime={e.at}
              >
                {ago(e.at, now)}
              </time>
            </li>
          );
        })}
    </ol>
  );
}
export function boardEvents(board: Board) {
  return board.tickets
    .flatMap((t) => t.events.map((e) => ({ ...e, ticketId: t.id })))
    .sort((a, b) => a.at.localeCompare(b.at));
}
export function ActivityFeed({
  board,
  limit = 8,
}: {
  board: Board;
  limit?: number;
}) {
  const events = boardEvents(board);
  if (!events.length) return null;
  return <EventList board={board} events={events} limit={limit} />;
}

export function BoardView({
  board,
  compact = false,
}: {
  board: Board;
  compact?: boolean;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const columns = COLUMNS.map((c) => ({
    ...c,
    tickets: board.tickets.filter(
      (t) =>
        t.status === c.id || (c.id === "done" && t.status === "cancelled"),
    ),
  }));
  return (
    <div
      className={cn(
        "grid gap-2",
        compact ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4",
      )}
      role="list"
      aria-label="Kanban board"
    >
      {columns.map((c) => (
        <section
          key={c.id}
          role="listitem"
          aria-label={c.title}
          className="min-w-0 rounded-lg bg-muted/40 p-1.5"
        >
          <header className="mb-1.5 flex items-center gap-1.5 px-1 text-[11px] font-medium text-muted-foreground">
            <span className={cn("size-1.5 rounded-full", TONE[c.id].dot)} />
            {c.title}
            <span className="ml-auto font-mono">{c.tickets.length}</span>
          </header>
          <div
            className={cn(
              "space-y-1.5",
              compact && "max-h-72 overflow-y-auto",
            )}
          >
            {c.tickets.map((t) => (
              <TicketCard
                key={t.id}
                board={board}
                ticket={t}
                open={open === t.id}
                onToggle={() => setOpen(open === t.id ? null : t.id)}
              />
            ))}
            {!c.tickets.length && (
              <p className="px-1 py-3 text-center text-[11px] text-muted-foreground/70">
                —
              </p>
            )}
          </div>
        </section>
      ))}
    </div>
  );
}

// Proportional bar of the columns: the board's progress at a glance.
export function ProgressBar({ board }: { board: Board }) {
  const total = board.tickets.filter((t) => t.status !== "cancelled").length;
  if (!total) return null;
  return (
    <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted">
      {(["done", "review", "doing", "todo"] as const).map((s) => {
        const n = board.tickets.filter((t) => t.status === s).length;
        return n ? (
          <div
            key={s}
            className={cn("h-full transition-all duration-500", TONE[s].dot)}
            style={{ width: (n / total) * 100 + "%" }}
            title={n + " " + s}
          />
        ) : null;
      })}
    </div>
  );
}

function Frame({
  children,
  bar,
  label,
}: {
  children: ReactNode;
  bar: ReactNode;
  label: string;
}) {
  return (
    <figure
      className="my-2 overflow-hidden rounded-lg border border-border bg-card text-xs shadow-sm"
      aria-label={label}
    >
      <div className="flex items-center gap-2 border-b border-border bg-muted/60 px-2.5 py-1.5">
        <span className="flex gap-1" aria-hidden>
          <span className="size-2 rounded-full bg-red-400/80" />
          <span className="size-2 rounded-full bg-amber-400/80" />
          <span className="size-2 rounded-full bg-emerald-400/80" />
        </span>
        <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded bg-background px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
          {bar}
        </div>
        <span className="shrink-0 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
          Stagehand
        </span>
      </div>
      {children}
    </figure>
  );
}
export function BrowseCard({
  board,
  browse: b,
  compact = false,
}: {
  board: Board;
  browse: Browse;
  compact?: boolean;
}) {
  const http = useHttp();
  const now = useNow(250, b.status === "running");
  const [zoom, setZoom] = useState(false);
  const member = board.members.find((m) => m.id === b.memberId);
  const shot = b.screenshot ? http + "/capture?id=" + b.screenshot : null;
  const progress = b.total
    ? Math.min(100, ((b.offset + b.chars) / b.total) * 100)
    : 0;
  return (
    <Frame
      label={"Stagehand " + b.kind}
      bar={
        <>
          {b.status === "running" ? (
            <Pulse />
          ) : (
            <span aria-hidden>{b.kind === "search" ? "⌕" : "🔒"}</span>
          )}
          <span className="truncate">
            {b.kind === "search"
              ? "search · " + b.target
              : (b.url ?? b.target).replace(/^https?:\/\//, "")}
          </span>
        </>
      }
    >
      {b.kind === "read" && !compact && (
        <div className="relative bg-muted/30">
          {shot ? (
            <button
              type="button"
              className="block w-full"
              onClick={() => setZoom(true)}
              aria-label="Enlarge page screenshot"
            >
              <img
                src={shot}
                alt={"Screenshot of " + (b.title || b.url)}
                loading="lazy"
                className="max-h-56 w-full object-cover object-top"
              />
            </button>
          ) : b.status === "running" ? (
            <div className="flex h-28 flex-col items-center justify-center gap-2 text-muted-foreground">
              <div className="h-1 w-40 overflow-hidden rounded-full bg-muted">
                <div className="h-full w-1/3 animate-pulse rounded-full bg-sky-500" />
              </div>
              Launching an isolated browser · {duration(b, now)}
            </div>
          ) : null}
        </div>
      )}
      <figcaption className="space-y-1.5 p-2.5">
        {b.kind === "read" && b.title && (
          <p className="truncate text-sm font-medium">
            {b.url ? <UrlLink href={b.url}>{b.title}</UrlLink> : b.title}
          </p>
        )}
        {b.kind === "search" && b.status === "running" && (
          <p className="text-muted-foreground">Searching the web…</p>
        )}
        {b.kind === "search" && b.results.length > 0 && (
          <ol className="space-y-0.5">
            {b.results.slice(0, compact ? 3 : 8).map((r, i) => (
              <li key={i} className="flex min-w-0 gap-1.5">
                <span className="font-mono text-[10px] text-muted-foreground">
                  {i + 1}
                </span>
                <UrlLink href={r.url} className="truncate hover:underline">
                  {r.title || r.url}
                </UrlLink>
                <span className="shrink-0 text-[10px] text-muted-foreground">
                  {host(r.url)}
                </span>
              </li>
            ))}
          </ol>
        )}
        {b.kind === "read" && b.status === "done" && (
          <>
            <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-sky-500"
                style={{ width: progress + "%" }}
              />
            </div>
            <p className="text-[11px] text-muted-foreground">
              {(b.offset + b.chars).toLocaleString()} of{" "}
              {b.total.toLocaleString()} characters · {b.links} links ·{" "}
              {b.images} images
            </p>
          </>
        )}
        {b.status === "failed" && (
          <p className="text-destructive">{b.error || "The read failed."}</p>
        )}
        <p className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
          {member && <WorkerChip board={board} member={member} />}
          {b.ticketId && <span className="font-mono">{b.ticketId}</span>}
          <span>{duration(b, now)}</span>
          {b.sourceId && <span className="font-mono">{b.sourceId}</span>}
        </p>
      </figcaption>
      {zoom && shot && (
        <ImageLightbox
          isOpen
          title={b.title || b.url || "Page"}
          imageAlt={b.title || "Page screenshot"}
          imageSrc={shot}
          onClose={() => setZoom(false)}
        />
      )}
    </Frame>
  );
}

const VERDICT = {
  approve: {
    label: "Approved",
    tone: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  },
  revise: {
    label: "Revisions requested",
    tone: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
  },
};
const SEVERITY = {
  critical: "bg-red-500/10 text-red-700 dark:text-red-300",
  major: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
  minor: "bg-muted text-muted-foreground",
};
export function ReviewCard({
  board,
  review: r,
}: {
  board: Board;
  review: Review;
}) {
  const nav = useBbNavigate();
  const member = r.memberId
    ? board.members.find((m) => m.id === r.memberId)
    : undefined;
  const sources = new Map(board.sources.map((s) => [s.id, s]));
  const cross = r.lab !== r.leadLab && r.lab !== "Unknown";
  return (
    <section className="my-2 rounded-lg border border-border bg-card p-3 text-xs shadow-sm">
      <header className="mb-2 flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">
          Final review · round {r.round}
        </span>
        {r.verdict ? (
          <span
            className={cn(
              "rounded px-1.5 py-0.5 font-medium",
              VERDICT[r.verdict].tone,
            )}
          >
            {VERDICT[r.verdict].label}
          </span>
        ) : r.completedAt ? (
          <span className="rounded bg-muted px-1.5 py-0.5">No verdict</span>
        ) : (
          <span className="inline-flex items-center gap-1.5 rounded bg-sky-500/10 px-1.5 py-0.5 text-sky-700 dark:text-sky-300">
            <Pulse /> Reviewing
          </span>
        )}
        <span className="flex-1" />
        <ExecutionBadge execution={r.execution} />
      </header>
      <p
        className={cn(
          "mb-2 inline-flex items-center gap-1.5 rounded px-1.5 py-0.5",
          cross
            ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
            : "bg-amber-500/10 text-amber-700 dark:text-amber-300",
        )}
      >
        {r.lab} ⟶ reviews ⟶ {r.leadLab}
      </p>
      {r.note && !cross && <p className="mb-2 text-muted-foreground">{r.note}</p>}
      {r.summary && <p className="mb-2 whitespace-pre-line">{r.summary}</p>}
      {r.issues.length > 0 && (
        <ul className="space-y-1">
          {r.issues.map((i, n) => (
            <li key={n} className="flex gap-1.5">
              <span
                className={cn(
                  "h-fit shrink-0 rounded px-1 py-px text-[10px] font-medium uppercase",
                  SEVERITY[i.severity],
                )}
              >
                {i.severity}
              </span>
              <span>
                {i.text}
                {i.sourceIds.map((id) => {
                  const s = sources.get(id);
                  return s ? (
                    <UrlLink
                      key={id}
                      href={s.url}
                      className="ml-1 text-muted-foreground underline"
                    >
                      {s.title}
                    </UrlLink>
                  ) : null;
                })}
              </span>
            </li>
          ))}
        </ul>
      )}
      {member?.threadId && (
        <button
          type="button"
          className="mt-2 text-[11px] underline"
          onClick={() => nav.toThread(member.threadId!)}
        >
          Open reviewer thread ↗
        </button>
      )}
    </section>
  );
}

function counts(board: Board) {
  return COLUMNS.map((c) => ({
    ...c,
    n: board.tickets.filter((t) => t.status === c.id).length,
  }));
}
export function BoardSummary({ board }: { board: Board }) {
  return (
    <span className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-muted-foreground">
      {counts(board).map((c) => (
        <span key={c.id} className="inline-flex items-center gap-1">
          <span className={cn("size-1.5 rounded-full", TONE[c.id].dot)} />
          {c.title} <span className="font-mono text-foreground">{c.n}</span>
        </span>
      ))}
    </span>
  );
}
// Live work in flight: one line per worker with a ticket.
export function InFlight({ board }: { board: Board }) {
  const doing = board.tickets.filter((t) => t.status === "doing");
  if (!doing.length) return null;
  return (
    <ul className="space-y-0.5">
      {doing.map((t) => {
        const b = latestBrowse(board, t);
        const worker = board.members.find((m) => m.id === t.memberId);
        return (
          <li key={t.id} className="flex min-w-0 items-center gap-1.5 text-[11px]">
            {b?.status === "running" ? (
              <Pulse />
            ) : (
              <span className="size-2 rounded-full bg-sky-500/50" />
            )}
            {worker && <WorkerChip board={board} member={worker} />}
            <span className="font-mono text-[10px] text-muted-foreground">
              {t.id}
            </span>
            <span className="truncate text-muted-foreground">
              {b ? browseLine(b) : "Planning · " + t.title}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

export function BoardPanel({
  board,
  compact = false,
  feed = 6,
}: {
  board: Board;
  compact?: boolean;
  feed?: number;
}) {
  const review = board.reviews[board.reviews.length - 1];
  return (
    <div className="space-y-2.5">
      <div className="space-y-1.5">
        <BoardSummary board={board} />
        <ProgressBar board={board} />
      </div>
      {board.tickets.length ? (
        <BoardView board={board} compact={compact} />
      ) : (
        <p className="text-xs text-muted-foreground">
          The lead has not planned any tickets yet.
        </p>
      )}
      {feed > 0 && boardEvents(board).length > 0 && (
        <div>
          <p className="mb-1 text-[11px] font-medium text-muted-foreground">
            Board activity
          </p>
          <ActivityFeed board={board} limit={feed} />
        </div>
      )}
      {review && <ReviewCard board={board} review={review} />}
    </div>
  );
}

// ---------- In-chat directives ----------

function useDirectiveBoard({ attributes, message }: PluginMessageDirectiveProps) {
  const membership = useMembership(attributes.run ? "" : message.threadId);
  const runId = attributes.run || membership.data || "";
  return useBoard(runId);
}
function DirectiveShell({
  children,
  title,
  board,
}: {
  children: ReactNode;
  title: string;
  board?: Board | null;
}) {
  const nav = useBbNavigate();
  return (
    <section className="my-2 rounded-xl border border-border bg-card p-3 shadow-sm">
      <header className="mb-2 flex items-center gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          {title}
        </span>
        <span className="flex-1" />
        {board && (
          <button
            type="button"
            className="truncate text-[11px] text-muted-foreground hover:underline"
            onClick={() => nav.toPluginPanel("desk", { subPath: board.id })}
          >
            {board.title} ↗
          </button>
        )}
      </header>
      {children}
    </section>
  );
}
function Unavailable({ props, loading }: { props: PluginMessageDirectiveProps; loading: boolean }) {
  return (
    <span className="text-xs text-muted-foreground">
      {loading ? "Loading research board…" : props.source}
    </span>
  );
}
export function BoardDirective(props: PluginMessageDirectiveProps) {
  const q = useDirectiveBoard(props);
  if (!q.data) return <Unavailable props={props} loading={q.isLoading} />;
  return (
    <DirectiveShell title="Research board · live" board={q.data}>
      <BoardPanel board={q.data} compact feed={5} />
    </DirectiveShell>
  );
}
export function TicketDirective(props: PluginMessageDirectiveProps) {
  const q = useDirectiveBoard(props);
  const ticket = q.data?.tickets.find(
    (t) => t.id === (props.attributes.ticket ?? "").toUpperCase(),
  );
  if (!q.data || !ticket)
    return <Unavailable props={props} loading={q.isLoading} />;
  const b = latestBrowse(q.data, ticket);
  return (
    <DirectiveShell
      title={"Ticket " + ticket.id + " · " + COLUMN_TITLE[ticket.status]}
      board={q.data}
    >
      <TicketCard board={q.data} ticket={ticket} open />
      {ticket.status === "doing" && b && (
        <BrowseCard board={q.data} browse={b} compact />
      )}
    </DirectiveShell>
  );
}
const COLUMN_TITLE: Record<TicketStatus, string> = {
  todo: "Backlog",
  doing: "In progress",
  review: "Review",
  done: "Done",
  cancelled: "Cancelled",
};
export function StagehandDirective(props: PluginMessageDirectiveProps) {
  const q = useDirectiveBoard(props);
  const b = q.data?.browsing.find((b) => b.id === props.attributes.browse);
  if (!q.data || !b) {
    if (q.data && !q.isLoading)
      return (
        <span className="text-xs text-muted-foreground">
          Stagehand session {props.attributes.browse} is no longer retained.
        </span>
      );
    return <Unavailable props={props} loading={q.isLoading} />;
  }
  return <BrowseCard board={q.data} browse={b} />;
}
export function ReviewDirective(props: PluginMessageDirectiveProps) {
  const q = useDirectiveBoard(props);
  const round = Number(props.attributes.round);
  const r =
    q.data?.reviews.find((r) => r.round === round) ??
    q.data?.reviews[q.data.reviews.length - 1];
  if (!q.data || !r) return <Unavailable props={props} loading={q.isLoading} />;
  return <ReviewCard board={q.data} review={r} />;
}

// ---------- Thread header rows ----------

export function ThreadHeaderRow({ threadId }: { threadId: string }) {
  const membership = useMembership(threadId);
  const q = useBoard(membership.data ?? "");
  const [open, setOpen] = useState(false);
  const board = q.data;
  if (!board) return null;
  const me = board.members.find((m) => m.threadId === threadId);
  if (!me) return null;
  if (me.role === "lead")
    return (
      <div className="border-b border-border bg-muted/20 px-3 py-1.5">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            className="shrink-0 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground hover:text-foreground"
          >
            {open ? "▾" : "▸"} Board
          </button>
          <BoardSummary board={board} />
          {me.paused && <span className="text-xs">{memberStatus(me)}</span>}
          <div className="ml-auto hidden w-32 sm:block">
            <ProgressBar board={board} />
          </div>
        </div>
        {!open && <div className="mt-1"><InFlight board={board} /></div>}
        {open && (
          <div className="mt-2 max-h-[55vh] overflow-y-auto pb-1">
            <BoardPanel board={board} compact feed={8} />
          </div>
        )}
      </div>
    );
  if (me.role === "reviewer") {
    const r = [...board.reviews].reverse().find((r) => r.memberId === me.id);
    return (
      <div className="flex items-center gap-2 border-b border-border bg-muted/20 px-3 py-1.5 text-[11px]">
        <span className="font-semibold uppercase tracking-wide text-muted-foreground">
          Final review
        </span>
        {me.paused && <span>{memberStatus(me)}</span>}
        {r && !me.paused && (
          <span className="text-muted-foreground">
            round {r.round} · {r.lab} reviewing {r.leadLab}
          </span>
        )}
        <ExecutionBadge execution={me.execution} className="ml-auto" />
      </div>
    );
  }
  const ticket = board.tickets.find(
    (t) => t.status === "doing" && t.memberId === me.id,
  );
  const b = [...board.browsing].reverse().find((b) => b.memberId === me.id);
  return <WorkerStrip board={board} me={me} ticket={ticket} browse={b} />;
}
function WorkerStrip({
  board,
  me,
  ticket,
  browse,
}: {
  board: Board;
  me: Member;
  ticket?: Ticket;
  browse?: Browse;
}) {
  const http = useHttp();
  const live = !me.paused && browse && (browse.status === "running" || ticket);
  return (
    <div className="flex items-center gap-2.5 border-b border-border bg-muted/20 px-3 py-1.5 text-[11px]">
      <span className="shrink-0 font-semibold uppercase tracking-wide text-muted-foreground">
        {memberLabel(board.members, me)}
      </span>
      {ticket ? (
        <span className="min-w-0 truncate">
          <span className="font-mono text-muted-foreground">{ticket.id}</span>{" "}
          {ticket.title}
        </span>
      ) : (
        <span className="text-muted-foreground">
          {me.paused ? memberStatus(me) : "Waiting for tickets"}
        </span>
      )}
      {live && browse && (
        <span className="ml-auto flex min-w-0 items-center gap-1.5 text-sky-700 dark:text-sky-300">
          {browse.status === "running" ? <Pulse /> : null}
          {browse.screenshot && (
            <img
              src={http + "/capture?id=" + browse.screenshot}
              alt=""
              className="h-5 w-8 rounded-sm border border-border object-cover object-top"
            />
          )}
          <span className="truncate">Stagehand · {browseLine(browse)}</span>
        </span>
      )}
      <ExecutionBadge
        execution={me.execution}
        className={live ? "hidden md:inline-flex" : "ml-auto"}
      />
    </div>
  );
}
