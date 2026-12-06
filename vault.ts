import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import {
  COLUMNS,
  memberStatus,
  sourceTitle,
  type Member,
  type Run,
  type Source,
  type SavedImage,
} from "./contract";

export function slug(title: string) {
  return (
    title
      .normalize("NFKD")
      .replace(/[^a-zA-Z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 50)
      .toLowerCase() || "research"
  );
}

function writeNote(path: string, content: string | Buffer) {
  try {
    const current = readFileSync(path);
    if (
      Buffer.isBuffer(content)
        ? current.equals(content)
        : current.toString("utf8") === content
    )
      return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, content, { flag: "wx" });
    renameSync(tmp, path);
  } finally {
    try {
      unlinkSync(tmp);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

// Keep captured page text inert in Obsidian (including wiki embeds and HTML).
function plain(value: string) {
  return value
    .replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)
    .replace(/([\\`*_{}\[\]()#!|~^=$%])/g, "\\$1")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .join(" ");
}
function link(path: string, label: string) {
  return (
    "[[" +
    path +
    "|" +
    label.replace(/[|\[\]\r\n<>]/g, " ").slice(0, 120) +
    "]]"
  );
}
const sourcePath = (s: Source) => "Sources/" + s.id + "-" + slug(s.title);
const memberPath = (m: Member) => "Assignments/" + m.id;
const sourceLink = (s: Source) => link(sourcePath(s), sourceTitle(s));
const memberLink = (m: Member) =>
  link(
    memberPath(m),
    m.role === "lead"
      ? "Research lead"
      : m.role === "reviewer"
        ? "Final reviewer"
        : m.task,
  );
function frontmatter(fields: Record<string, string | string[]>) {
  return (
    "---\n" +
    Object.entries(fields)
      .map(([k, v]) => k + ": " + JSON.stringify(v))
      .join("\n") +
    "\n---\n\n"
  );
}

const mediaPath = (img: SavedImage) => "Media/" + img.digest + "." + img.format;
function imageLines(img: SavedImage) {
  return [
    "![[" + mediaPath(img) + "|480]]",
    "",
    plain(img.caption),
    "",
    [
      img.credit && plain(img.credit),
      img.rights && plain(img.rights),
      "[Image file](<" +
        img.url.replace(/>/g, "%3E").replace(/</g, "%3C") +
        ">)",
    ]
      .filter(Boolean)
      .join(" · "),
    "",
  ];
}
export function exportVault(
  run: Run,
  file: (digest: string) => Buffer | undefined,
  rebuild = false,
) {
  const write = (
    file: string,
    fields: Record<string, string | string[]>,
    lines: string[],
  ) =>
    writeNote(
      join(run.vault, file + ".md"),
      frontmatter(fields) + lines.join("\n") + "\n",
    );
  const sourceById = new Map(run.sources.map((s) => [s.id, s]));
  const byId = new Map(run.members.map((m) => [m.id, m]));
  const topics = [
    ...new Set(run.sources.flatMap((s) => s.notes.flatMap((n) => n.tags))),
  ].sort();
  mkdirSync(join(run.vault, ".obsidian"), { recursive: true });
  const illustrated = run.sources.filter((s) => s.images?.length);
  if (illustrated.length) {
    for (const s of illustrated)
      for (const img of s.images!) {
        const path = join(run.vault, mediaPath(img));
        if (!rebuild && existsSync(path)) continue;
        const bytes = file(img.digest);
        if (!bytes) throw new Error("Missing captured image " + img.digest);
        writeNote(path, bytes);
      }
    write("Image gallery", { tags: ["research/images"] }, [
      "# Image gallery",
      "",
      "[[Home]] · [[Source index]]",
      "",
      ...illustrated.flatMap((s) => [
        "## " + plain(sourceTitle(s)),
        "",
        sourceLink(s),
        "",
        ...s.images!.flatMap(imageLines),
      ]),
    ]);
  }
  write(
    "Home",
    { tags: ["research/index"], status: run.status, created: run.createdAt },
    [
      "# " + plain(run.title),
      "",
      plain(run.brief),
      "",
      "[[Synthesis]] · [[Board]] · [[Source index]] · [[Research log]]" +
        (illustrated.length ? " · [[Image gallery]]" : ""),
      "",
      "## Assignments",
      ...run.members.map((m) => "- " + memberLink(m) + " · " + memberStatus(m)),
      "",
      "## Topics",
      ...topics.map((t) => "- #" + t),
    ],
  );
  write("Synthesis", { tags: ["research/synthesis"], status: run.status }, [
    "# Synthesis",
    "",
    "[[Home]]" + (illustrated.length ? " · [[Image gallery]]" : ""),
    "",
    ...(run.report
      ? [
          plain(run.report.overview),
          "",
          "## Findings",
          ...run.report.findings.map(
            (f) =>
              "- " +
              plain(f.claim) +
              " " +
              f.sourceIds
                .map((id) => sourceLink(sourceById.get(id)!))
                .join(" · "),
          ),
          "",
          "## Open questions",
          ...run.report.gaps.map((g) => "- " + plain(g)),
        ]
      : run.draft
        ? [
            "A draft synthesis is with the final reviewer.",
            "",
            plain(run.draft.overview),
          ]
      : [
          "The research lead is gathering evidence.",
          "",
          ...run.sources.flatMap((s) =>
            s.notes.map((n) => "- " + plain(n.summary) + " " + sourceLink(s)),
          ),
        ]),
  ]);
  write("Board", { tags: ["research/board"] }, [
    "# Board",
    "",
    "[[Home]] · [[Synthesis]]",
    "",
    ...[...COLUMNS, { id: "cancelled" as const, title: "Cancelled" }].flatMap(
      (col) => {
        const tickets = run.tickets.filter((t) => t.status === col.id);
        if (!tickets.length) return [];
        return [
          "## " + col.title,
          "",
          ...tickets.flatMap((t) => {
            const worker = t.memberId ? byId.get(t.memberId) : undefined;
            return [
              "### " + t.id + " · " + plain(t.title),
              "",
              plain(t.description),
              "",
              ...(t.parentId ? ["Follow-up of " + t.parentId, ""] : []),
              ...(worker ? ["Worker · " + memberLink(worker), ""] : []),
              ...(t.result
                ? [
                    "**Result** · " + plain(t.result.summary),
                    "",
                    ...t.result.sourceIds
                      .filter((id) => sourceById.has(id))
                      .map((id) => "- " + sourceLink(sourceById.get(id)!)),
                    ...t.result.openQuestions.map(
                      (q) => "- Open question · " + plain(q),
                    ),
                    "",
                  ]
                : []),
              ...(t.review ? ["**Lead review** · " + plain(t.review), ""] : []),
            ];
          }),
        ];
      },
    ),
  ]);
  if (run.reviews.length)
    write("Final review", { tags: ["research/review"] }, [
      "# Final review",
      "",
      "[[Home]] · [[Synthesis]]",
      "",
      ...run.reviews.flatMap((r) => [
        "## Round " + r.round + " · " + (r.verdict ?? (r.completedAt ? "no verdict" : "in progress")),
        "",
        plain(
          (r.execution
            ? r.execution.providerId + " · " + r.execution.model + " · " + r.execution.reasoningLevel
            : "BB default") +
            " · " +
            r.note,
        ),
        "",
        ...(r.summary ? [plain(r.summary), ""] : []),
        ...r.issues.map(
          (i) =>
            "- **" +
            i.severity +
            "** " +
            plain(i.text) +
            " " +
            i.sourceIds
              .filter((id) => sourceById.has(id))
              .map((id) => sourceLink(sourceById.get(id)!))
              .join(" · "),
        ),
        "",
      ]),
    ]);
  write("Source index", { tags: ["research/index"] }, [
    "# Source index",
    "",
    "[[Home]]",
    "",
    ...run.sources.map(
      (s) =>
        "- " +
        sourceLink(s) +
        " · " +
        new URL(s.url).hostname +
        " " +
        [...new Set(s.notes.flatMap((n) => n.tags))]
          .map((t) => "#" + t)
          .join(" "),
    ),
  ]);
  for (const s of run.sources) {
    const tags = [...new Set(s.notes.flatMap((n) => n.tags))];
    write(
      sourcePath(s),
      {
        tags: ["research/source", ...tags],
        url: s.url,
        captured: s.capturedAt,
        aliases: [sourceTitle(s)],
      },
      [
        "# " + plain(sourceTitle(s)),
        "",
        "[Original page](<" +
          s.url.replace(/>/g, "%3E").replace(/</g, "%3C") +
          ">) · [[Source index]]",
        "",
        "## Findings",
        ...s.notes.flatMap((n) => [
          "",
          plain(n.summary),
          ...(n.limitation ? ["", "Limitation — " + plain(n.limitation)] : []),
          "",
          memberLink(byId.get(n.memberId)!),
        ]),
        "",
        ...(s.images?.length
          ? ["## Images", "", ...s.images.flatMap(imageLines)]
          : []),
        "## Captured excerpt",
        "",
        "> " + plain(s.excerpt),
        "",
        "Collected by " + memberLink(byId.get(s.memberId)!),
      ],
    );
  }
  for (const m of run.members) {
    write(
      memberPath(m),
      {
        tags: ["research/assignment"],
        role: m.role,
        status: memberStatus(m),
        thread: m.threadId ?? "",
      },
      [
        "# " + plain(m.role === "lead" ? "Research lead" : m.task),
        "",
        "[[Home]]",
        "",
        plain(m.task),
        "",
        plain(m.detail),
        "",
        "## Sources",
        ...run.sources
          .filter(
            (s) =>
              s.memberId === m.id || s.notes.some((n) => n.memberId === m.id),
          )
          .map((s) => "- " + sourceLink(s)),
      ],
    );
  }
  write("Research log", { tags: ["research/log"] }, [
    "# Research log",
    "",
    "[[Home]]",
    "",
    ...run.log.map((e) => "- " + e.at + " · " + plain(e.text)),
  ]);
}
