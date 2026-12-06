import { useEffect, useRef, useState, type PointerEvent } from "react";
import {
  experimental_useRpcQuery as useQuery,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { contract, MAX_REVIEW_ROUNDS, type Board } from "./contract";
import { Icon } from "./components/ui/icon";
import { cn } from "./lib/utils";
import { BoardSummary, InFlight, ProgressBar, useBoard } from "./kanban";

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

function RunProgress({
  id,
  onHide,
  onOpen,
}: {
  id: string;
  onHide: () => void;
  onOpen: () => void;
}) {
  const board = useBoard(id).data;
  if (!board) return null;
  const p = progressOf(board);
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
            board.status === "published" ? "bg-emerald-500" : "bg-sky-500",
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
      {board.status === "open" && <InFlight board={board} />}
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
            />
          ))}
        </ul>
      )}
    </div>
  );
}
