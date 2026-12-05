import type Database from "better-sqlite3";
import type { Run, ImageCandidate, SavedImage } from "./contract";
import { runSchema, summary } from "./contract";
import { exportVault } from "./vault";

export function record(run: Run, text: string) {
  run.log.push({ at: new Date().toISOString(), text });
}

export class Store {
  constructor(
    private db: Database.Database,
    private changed: (tags: string[]) => void,
  ) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS investigations (id TEXT PRIMARY KEY, updated TEXT NOT NULL, summary TEXT NOT NULL, body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS membership (thread TEXT PRIMARY KEY, run TEXT NOT NULL); CREATE TABLE IF NOT EXISTS pending_exports (run TEXT PRIMARY KEY)",
    );
    db.exec(`CREATE TABLE IF NOT EXISTS image_candidates (run TEXT, source TEXT, url TEXT, PRIMARY KEY(run,source,url));
      CREATE TABLE IF NOT EXISTS image_files (digest TEXT PRIMARY KEY, format TEXT NOT NULL, bytes BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS captures (id TEXT PRIMARY KEY, run TEXT NOT NULL, bytes BLOB NOT NULL)`);
  }
  list() {
    return this.db
      .prepare("SELECT summary FROM investigations ORDER BY updated DESC")
      .all()
      .map((row) =>
        summary.parse(JSON.parse((row as { summary: string }).summary)),
      );
  }
  find(id: string) {
    const row = this.db
      .prepare("SELECT body FROM investigations WHERE id = ?")
      .get(id) as { body: string } | undefined;
    return row ? runSchema.parse(JSON.parse(row.body)) : null;
  }
  get(id: string) {
    const run = this.find(id);
    if (!run) throw new Error("Investigation could not be found.");
    return run;
  }
  forThread(threadId: string) {
    return (
      (
        this.db
          .prepare("SELECT run FROM membership WHERE thread = ?")
          .get(threadId) as { run: string } | undefined
      )?.run ?? null
    );
  }
  rememberImages(run: string, source: string, candidates: ImageCandidate[]) {
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO image_candidates VALUES (?,?,?)",
    );
    this.db.transaction(() => {
      for (const c of candidates) insert.run(run, source, c.url);
    })();
  }
  discovered(run: string, source: string, url: string) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM image_candidates WHERE run=? AND source=? AND url=?",
      )
      .get(run, source, url);
  }
  imageFile(digest: string) {
    return this.db
      .prepare("SELECT format,bytes FROM image_files WHERE digest=?")
      .get(digest) as { format: string; bytes: Buffer } | undefined;
  }
  // Stagehand screenshots shown on the board; not part of the vault.
  saveCapture(id: string, run: string, bytes: Buffer) {
    this.db
      .prepare("INSERT OR REPLACE INTO captures VALUES (?,?,?)")
      .run(id, run, bytes);
  }
  capture(id: string) {
    return (
      this.db.prepare("SELECT bytes FROM captures WHERE id=?").get(id) as
        | { bytes: Buffer }
        | undefined
    )?.bytes;
  }
  dropCaptures(ids: string[]) {
    const del = this.db.prepare("DELETE FROM captures WHERE id=?");
    this.db.transaction(() => ids.forEach((id) => del.run(id)))();
  }
  recoverExports() {
    for (const row of this.db
      .prepare("SELECT run FROM pending_exports")
      .all()) {
      this.save(this.get((row as { run: string }).run));
    }
  }
  save(run: Run, file?: { image: SavedImage; bytes: Buffer }, rebuild = false) {
    run.updatedAt = new Date().toISOString();
    run.sourceCount = run.sources.length;
    run.collectorCount = run.members.filter(
      (m) => m.role === "collector",
    ).length;
    // Commit research before projecting it to disk. A full disk or unavailable
    // vault leaves evidence recoverable from SQLite via the export action.
    const persist = () =>
      this.db
        .prepare("INSERT OR REPLACE INTO investigations VALUES (?, ?, ?, ?)")
        .run(
          run.id,
          run.updatedAt,
          JSON.stringify(summary.parse(run)),
          JSON.stringify(run),
        );
    const tags = ["runs", "run-" + run.id];
    this.db.transaction(() => {
      if (file)
        this.db
          .prepare("INSERT OR IGNORE INTO image_files VALUES (?,?,?)")
          .run(file.image.digest, file.image.format, file.bytes);
      persist();
      this.db
        .prepare("INSERT OR IGNORE INTO pending_exports VALUES (?)")
        .run(run.id);
      for (const m of run.members) {
        if (m.threadId && !this.forThread(m.threadId)) {
          this.db
            .prepare("INSERT INTO membership VALUES (?, ?)")
            .run(m.threadId, run.id);
          tags.push("members");
        }
      }
    })();
    let error: string | null = null;
    try {
      exportVault(run, (digest) => this.imageFile(digest)?.bytes, rebuild);
      this.db.prepare("DELETE FROM pending_exports WHERE run = ?").run(run.id);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    if (run.exportError !== error) {
      run.exportError = error;
      persist();
    }
    this.changed(tags);
  }
}
