import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent,
} from "react";
import {
  experimental_useProviders as useProviders,
  experimental_useRpcQuery as useQuery,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import {
  contract,
  healthOf,
  MAX_REVIEW_ROUNDS,
  type Board,
  type Health,
  type ProviderUsage,
  WORKING,
} from "./contract";
import { Icon } from "./components/ui/icon";
import { cn } from "./lib/utils";
import {
  BoardSummary,
  InFlight,
  ProgressBar,
  ProviderGlyph,
  useBoard,
} from "./kanban";

// App-wide floating widget: progress of every running investigation, visible
// from any thread or route. Collapses to a pill and can be dragged out of the
// way; both choices persist per window.

const STORE = "bb-research:widget";
type Prefs = { open: boolean; x: number; y: number; hidden: string[] };
const DEFAULTS: Prefs = { open: true, x: 16, y: 88, hidden: [] };

function loadPrefs(): Prefs {
  try {
    const raw = JSON.parse(window.localStorage.getItem(STORE) ?? "null");
    if (!raw || typeof raw !== "object") return DEFAULTS;
    return {
      open: typeof raw.open === "boolean" ? raw.open : DEFAULTS.open,
      x: Number.isFinite(raw.x) ? raw.x : DEFAULTS.x,
      y: Number.isFinite(raw.y) ? raw.y : DEFAULTS.y,
      hidden: Array.isArray(raw.hidden)
        ? raw.hidden.filter((h: unknown) => typeof h === "string").slice(-50)
        : [],
    };
  } catch {
    return DEFAULTS;
  }
}
function usePrefs() {
  const [prefs, setPrefs] = useState(loadPrefs);
  useEffect(() => {
    try {
      window.localStorage.setItem(STORE, JSON.stringify(prefs));
    } catch {
      // Storage may be unavailable; the widget still works for this session.
    }
  }, [prefs]);
  return [prefs, setPrefs] as const;
}

// Keep the widget on screen when the window shrinks or after a drag.
function clamp(v: number, max: number) {
  return Math.min(Math.max(8, v), Math.max(8, max));
}

export function progressOf(board: Board) {
  const live = board.tickets.filter((t) => t.status !== "cancelled");
  const done = live.filter((t) => t.status === "done").length;
  const pending = [...board.reviews].reverse().find((r) => !r.completedAt);
  let phase: string;
  if (board.status === "published") phase = "Published";
  else if (board.status === "review" || pending)
    phase = `Final review · round ${pending?.round ?? board.reviews.length}/${MAX_REVIEW_ROUNDS}`;
  else if (!live.length) phase = "Planning";
  else if (done === live.length) phase = "Synthesizing";
  else phase = "Researching";
  const pct =
    board.status === "published"
      ? 100
      : live.length
        ? Math.round((done / live.length) * 100)
        : 0;
  return { done, total: live.length, phase, pct };
}

// Re-evaluate time-based state (stall detection, reset countdowns).
export function useTick(ms: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

export function until(at: number, now: number) {
  const m = Math.max(0, Math.round((at - now) / 60_000));
  if (m < 1) return "now";
  if (m < 60) return m + "m";
  const h = Math.floor(m / 60);
  if (h < 48) return h + "h " + (m % 60) + "m";
  return Math.round(h / 24) + "d";
}

const HEALTH_TONE: Record<Health["state"], string> = {
  running: "text-muted-foreground",
  limited: "text-amber-700 dark:text-amber-300",
  paused: "text-muted-foreground",
  stalled: "text-red-700 dark:text-red-300",
  done: "text-muted-foreground",
};

// Pause, resume, or restart a whole investigation. Shared by the floating
// widget and the desk overview.
export function RunControls({
  board,
  now,
  className,
  verbose = false,
}: {
  board: Pick<Board, "id" | "status" | "paused" | "members">;
  now: number;
  className?: string;
  /** Also label a healthy run ("Running"); the widget omits it to save space. */
  verbose?: boolean;
}) {
  const rpc = useRpc<typeof contract>();
  const [pending, setPending] = useState(false),
    [error, setError] = useState("");
  const health = healthOf(board, now);
  if (health.state === "done") return null;
  async function act(method: "pause" | "resume") {
    setPending(true);
    setError("");
    try {
      await rpc.call(method, { runId: board.id });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  }
  // A pause BB could not confirm leaves a paused thread running; allow retry.
  const canPause =
    !board.paused ||
    board.members.some((m) => m.paused && WORKING.includes(m.state));
  const canResume = health.state === "paused" || health.state === "stalled";
  const reset =
    health.resetsAt && health.resetsAt > now
      ? " · resets in " + until(health.resetsAt, now)
      : "";
  return (
    <div className={cn("space-y-1", className)}>
      <div className="flex items-center gap-2 text-[11px]">
        {(verbose || health.state !== "running") && (
          <span
            role="status"
            className={cn("min-w-0 flex-1 truncate font-medium", HEALTH_TONE[health.state])}
          >
            {health.text}
            {reset}
          </span>
        )}
        <span className="ml-auto flex shrink-0 gap-1">
          {canResume && (
            <button
              type="button"
              disabled={pending}
              onClick={() => void act("resume")}
              title={
                health.state === "paused"
                  ? "Resume the threads and let workers pick up the backlog"
                  : "Unpause threads, prompt the lead, and dispatch workers"
              }
              className="rounded-md border border-border px-2 py-0.5 font-medium hover:bg-muted disabled:opacity-50"
            >
              {health.state === "paused" ? "Resume" : "Restart"}
            </button>
          )}
          {canPause && (
            <button
              type="button"
              disabled={pending}
              onClick={() => void act("pause")}
              title="Stop every thread and hold the backlog until you resume"
              className="rounded-md px-2 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              Pause
            </button>
          )}
        </span>
      </div>
      {error && (
        <p role="alert" className="break-words text-[11px] text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

// Providers an investigation runs on: its threads and the team's choices.
export function providersOf(board: Pick<Board, "members" | "team">) {
  const ids = new Set<string>();
  for (const m of board.members) {
    if (m.state === "archived" || m.state === "deleted") continue;
    const id = m.providerId ?? m.execution?.providerId;
    if (id) ids.add(id);
  }
  for (const e of [board.team.lead, board.team.worker, board.team.reviewer])
    if (e) ids.add(e.providerId);
  return [...ids];
}

function UsageBar({ percent }: { percent: number }) {
  return (
    <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
      <div
        className={cn(
          "h-full transition-all duration-500",
          percent >= 100
            ? "bg-red-500"
            : percent >= 80
              ? "bg-amber-500"
              : "bg-emerald-500",
        )}
        style={{ width: Math.min(100, percent) + "%" }}
      />
    </div>
  );
}

// Subscription windows of the providers the running investigations use, so
// the researcher can see a limit coming and pause or switch providers.
export function UsagePanel({
  providerIds,
  limited,
  now,
}: {
  providerIds: string[];
  limited: Set<string>;
  now: number;
}) {
  const usage = useQuery({ contract, method: "usage", input: null });
  const { providers } = useProviders();
  if (!providerIds.length) return null;
  const rows = providerIds.map((id) => ({
    id,
    name: providers.find((p) => p.id === id)?.displayName ?? id,
    usage: usage.data?.providers.find((p) => p.providerId === id),
  }));
  return (
    <section aria-label="Provider usage" className="space-y-2 px-3 py-2.5">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
        Usage
      </p>
      {rows.map((row) => (
        <ProviderRow
          key={row.id}
          {...row}
          limited={limited.has(row.id)}
          loading={!usage.data && !usage.error}
          now={now}
        />
      ))}
    </section>
  );
}

function ProviderRow({
  id,
  name,
  usage,
  limited,
  loading,
  now,
}: {
  id: string;
  name: string;
  usage?: ProviderUsage;
  limited: boolean;
  loading: boolean;
  now: number;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5 text-xs">
        <ProviderGlyph id={id} className="size-3.5" />
        <span className="font-medium">{name}</span>
        {usage?.planLabel && (
          <span className="text-[11px] text-muted-foreground">
            {usage.planLabel}
          </span>
        )}
        {limited && (
          <span className="ml-auto text-[11px] font-medium text-red-700 dark:text-red-300">
            Limit reached
          </span>
        )}
      </div>
      {usage?.status === "ok" && usage.windows.length > 0 ? (
        usage.windows.map((w) => {
          const reset = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
          return (
            <div key={w.label} className="space-y-0.5">
              <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                <span className="truncate">{w.label}</span>
                <span className="ml-auto shrink-0 font-mono text-foreground">
                  {w.usedPercent}%
                </span>
                {Number.isFinite(reset) && (
                  <span className="shrink-0">· resets in {until(reset, now)}</span>
                )}
              </div>
              <UsageBar percent={w.usedPercent} />
            </div>
          );
        })
      ) : (
        <p className="text-[11px] text-muted-foreground">
          {loading
            ? "Checking usage…"
            : usage?.status === "error"
              ? "Usage unavailable · " + usage.message
              : "No usage limits reported"}
        </p>
      )}
    </div>
  );
}

type Report = { providers: string[]; limited: string[]; health: Health["state"] };
type OnReport = (id: string, report: Report | null) => void;

// Each listed investigation tells the widget which providers it uses and how
// it is doing, for the shared usage panel and the (possibly collapsed) header.
function useRunReport(id: string, onReport: OnReport) {
  const board = useBoard(id).data;
  const now = useTick(15_000);
  const report: Report | null =
    board && board.status !== "published"
      ? {
          providers: providersOf(board),
          limited: board.members.flatMap((m) =>
            m.paused === "capacity" && m.providerId ? [m.providerId] : [],
          ),
          health: healthOf(board, now).state,
        }
      : null;
  const key = JSON.stringify(report);
  useEffect(() => {
    onReport(id, report);
    // `key` captures the report's content; the object itself is new each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, key, onReport]);
  useEffect(() => () => onReport(id, null), [id, onReport]);
  return { board, now };
}

function RunReporter({ id, onReport }: { id: string; onReport: OnReport }) {
  useRunReport(id, onReport);
  return null;
}

function RunProgress({
  id,
  onHide,
  onOpen,
  onReport,
}: {
  id: string;
  onHide: () => void;
  onOpen: () => void;
  onReport: OnReport;
}) {
  const { board, now } = useRunReport(id, onReport);
  if (!board) return null;
  const p = progressOf(board);
  const health = healthOf(board, now);
  return (
    <li className="space-y-1.5 px-3 py-2.5">
      <div className="flex items-start gap-2">
        <button
          type="button"
          onClick={onOpen}
          className="min-w-0 flex-1 text-left text-sm font-medium leading-snug hover:underline"
          title="Open investigation"
        >
          <span className="line-clamp-2 break-words">{board.title}</span>
        </button>
        <span className="shrink-0 font-mono text-xs text-muted-foreground">
          {p.pct}%
        </span>
        {board.status === "published" && (
          <button
            type="button"
            onClick={onHide}
            aria-label="Dismiss"
            className="-mr-1 shrink-0 px-1 text-muted-foreground hover:text-foreground"
          >
            ×
          </button>
        )}
      </div>
      <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
        <span
          className={cn(
            "size-1.5 rounded-full",
            board.status === "published"
              ? "bg-emerald-500"
              : health.state === "stalled"
                ? "bg-red-500"
                : health.state === "paused"
                  ? "bg-muted-foreground"
                  : health.state === "limited"
                    ? "bg-amber-500"
                    : "bg-sky-500",
          )}
        />
        {p.phase}
        {p.total > 0 && (
          <span className="ml-auto font-mono">
            {p.done}/{p.total} tickets
          </span>
        )}
      </div>
      <ProgressBar board={board} />
      {board.status === "open" && p.total > 0 && <BoardSummary board={board} />}
      {board.status === "open" && !board.paused && <InFlight board={board} />}
      <RunControls board={board} now={now} />
    </li>
  );
}

export function ResearchWidget() {
  const runs = useQuery({ contract, method: "list", input: null });
  const nav = useBbNavigate();
  const [prefs, setPrefs] = usePrefs();
  // Investigations seen running in this window stay listed after they publish
  // so the user sees them finish, until dismissed.
  const seen = useRef(new Set<string>());
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ px: number; py: number; x: number; y: number } | null>(
    null,
  );
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [reports, setReports] = useState<Record<string, Report>>({});
  const onReport = useCallback((id: string, report: Report | null) => {
    setReports((all) => {
      if (!report) {
        if (!(id in all)) return all;
        const { [id]: _gone, ...rest } = all;
        return rest;
      }
      return JSON.stringify(all[id]) === JSON.stringify(report)
        ? all
        : { ...all, [id]: report };
    });
  }, []);
  const now = useTick(30_000);
  useEffect(() => {
    const update = () =>
      setSize({ w: window.innerWidth, h: window.innerHeight });
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  const all = runs.data ?? [];
  for (const r of all) if (r.status !== "published") seen.current.add(r.id);
  const shown = all.filter(
    (r) =>
      !prefs.hidden.includes(r.id) &&
      (r.status !== "published" || seen.current.has(r.id)),
  );
  if (!shown.length) return null;
  const active = shown.filter((r) => r.status !== "published").length;
  const live = Object.entries(reports)
    .filter(([id]) => shown.some((r) => r.id === id))
    .map(([, r]) => r);
  const stalled = live.filter((r) => r.health === "stalled").length;
  const paused = live.filter((r) => r.health === "paused").length;
  const providerIds = [...new Set(live.flatMap((r) => r.providers))].sort();
  const limited = new Set(live.flatMap((r) => r.limited));

  const box = ref.current?.getBoundingClientRect();
  const right = clamp(prefs.x, size.w - (box?.width ?? 0) - 8);
  const bottom = clamp(prefs.y, size.h - (box?.height ?? 0) - 8);

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    if ((e.target as HTMLElement).closest("button")) return;
    drag.current = { px: e.clientX, py: e.clientY, x: right, y: bottom };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d) return;
    setPrefs((p) => ({
      ...p,
      x: d.x - (e.clientX - d.px),
      y: d.y - (e.clientY - d.py),
    }));
  }
  function onPointerUp() {
    drag.current = null;
  }
  const open = (id: string) => nav.toPluginPanel("desk", { subPath: id });
  const hide = (id: string) =>
    setPrefs((p) => ({ ...p, hidden: [...p.hidden, id] }));

  return (
    <div
      ref={ref}
      role="region"
      aria-label="Research progress"
      style={{ right, bottom }}
      className={cn(
        "fixed z-40 overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-lg",
        prefs.open ? "w-80 max-w-[calc(100vw-16px)]" : "w-auto",
      )}
    >
      <div
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        className="flex cursor-grab touch-none select-none items-center gap-2 px-3 py-2 active:cursor-grabbing"
      >
        <Icon name="Explore" className="size-4 shrink-0 text-muted-foreground" />
        <span className="text-xs font-semibold">
          {active
            ? `Researching · ${active} ${active === 1 ? "investigation" : "investigations"}`
            : "Research finished"}
        </span>
        {stalled > 0 && (
          <span className="text-[11px] font-medium text-red-700 dark:text-red-300">
            {stalled} stalled
          </span>
        )}
        {paused > 0 && (
          <span className="text-[11px] text-muted-foreground">
            {paused} paused
          </span>
        )}
        <button
          type="button"
          onClick={() => setPrefs((p) => ({ ...p, open: !p.open }))}
          aria-expanded={prefs.open}
          aria-label={prefs.open ? "Collapse" : "Expand"}
          className="ml-auto px-1 text-xs text-muted-foreground hover:text-foreground"
        >
          {prefs.open ? "▾" : "▴"}
        </button>
      </div>
      {prefs.open && (
        <ul className="max-h-[50vh] divide-y divide-border overflow-y-auto border-t border-border">
          {shown.map((r) => (
            <RunProgress
              key={r.id}
              id={r.id}
              onOpen={() => open(r.id)}
              onHide={() => hide(r.id)}
              onReport={onReport}
            />
          ))}
        </ul>
      )}
      {!prefs.open &&
        shown.map((r) => <RunReporter key={r.id} id={r.id} onReport={onReport} />)}
      {prefs.open && providerIds.length > 0 && (
        <div className="border-t border-border">
          <UsagePanel providerIds={providerIds} limited={limited} now={now} />
        </div>
      )}
    </div>
  );
}
