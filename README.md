# BB Research

Run an internet investigation as a team of BB threads on a Kanban board, and follow the evidence into an Obsidian vault. The research lead plans tickets and reviews each result. Workers pull tickets, read public pages through Stagehand v4, and attach findings, limitations, and topic tags to the sources they used. Before publication, a reviewer from a different AI lab checks the synthesis.

## Install

Requires BB 0.51 with Plugin SDK 0.6.216 or compatible, Node 22.18 or later for development, and a local Chrome or Chromium executable on the **BB server machine**.

```sh
npm ci --include=dev
npm run build
bb plugin install .
```

Open **Research** in BB's navigation. Under Settings → Plugins → Research, optionally set the vault parent directory, Chrome executable, or Browserbase search API key. The default parent is `~/BB Research` on the BB server. Your BB provider handles research reasoning. Stagehand reads pages with its deterministic browser API and needs no separate model key.

## Run an investigation

1. Choose **New investigation**, select the BB project, enter a brief, and choose the number of parallel workers. Under **Team**, pick a harness, model, and effort for the lead and for the workers (or keep **Same as lead**). The **Final reviewer** defaults to **Automatic**: the default model of an available harness from a different AI lab than the lead, at the highest effort below auto-delegation. With a Claude Code lead this selects Codex, and with a Codex lead it selects Claude Code. You can choose the reviewer yourself instead. For example, ask “How do Obsidian's internal links and properties support a searchable literature review? Use the official help as the starting source.”
2. The lead splits the brief into tickets on the board: **Backlog → In progress → Review → Done**. Worker threads start automatically up to the parallel limit. Each worker claims one ticket per turn, researches it, and submits it to **Review**. BB notifies the lead, which accepts the ticket, sends it back for rework, or closes it with follow-up tickets. Idle workers are woken when new tickets arrive. A worker that ends its turn without submitting is reminded once, and then its final reply is submitted for review. A failed or deleted worker's ticket returns to the backlog.
3. When the board is settled, the lead submits its synthesis. The final reviewer verifies findings against the cited sources and approves or requests revisions. Approval publishes the synthesis. After three revision rounds the lead can publish directly, with remaining disagreements listed as gaps.
4. Open **Overview** to see the live board, the team, the threads, and activity. Add a ticket yourself, or change the worker and reviewer models for threads started later. Pick a thread in the sidebar, compose a direction or select a suggested focus, then choose **Send direction**. BB steers an active turn or starts a new turn in an idle thread. **Stop** interrupts the selected thread. The **Research** side-panel tab also exposes controls alongside a participating conversation.
5. For visual topics, collectors select representative images from the pages they read. Browse the **Image gallery** to enlarge posters or search by caption, creator, source, and tag. To add an image yourself, expand its record in **Source library**, choose **Find images**, then save it with a caption and any stated credit or rights. This also works on previously published investigations.
6. Search the **Source library** by title, domain, excerpt, finding, or tag. Expand a source to see its evidence and limitations. **Activity** records directions, assignments, reads, and thread transitions.
7. Open **Synthesis** for the lead's report. Each finding links to its source records. A new direction from the desk reopens a published investigation. The previous synthesis remains readable while the team works on a revision.
8. In Obsidian, use **Open folder as vault** on the directory shown under **Synthesis**. The vault updates during the investigation.

When a provider reaches a usage limit, Research pauses the affected thread, clears its automatic retries, and returns its unfinished ticket to the backlog. The thread’s latest update includes the reset time when the provider supplies one. After capacity returns, select the thread and choose **Send direction** to resume it, or choose **Restart** for the whole investigation. To continue the backlog on another provider, change the worker provider under **Team**. Pauses survive a plugin reload. If BB is still stopping a thread, **Stop** remains available for another attempt.

### Pause, resume, and restart

The floating progress widget and **Overview** show each investigation's health and the controls for it:

- **Pause** stops every thread of the investigation, cancels their automatic retries, and returns held tickets to the backlog. No worker is woken or started while it is paused, even when tickets are added. A direction sent to one thread resumes only that thread.
- **Resume** unpauses the threads, prompts the lead to continue from the board, and dispatches workers to the backlog.
- **Restart** appears when an investigation has **stalled**: no thread has worked for 90 seconds while the investigation is unpublished, or every working thread is parked on a provider limit. Restart unpauses the threads, prompts the idle lead (or continues an interrupted final review), and dispatches workers. A thread whose provider limit has not reset yet pauses again with the new reset time.

The widget header flags stalled and paused investigations, also while collapsed. `bb research pause <run-id>` and `bb research resume <run-id>` do the same from the CLI.

### Provider usage

Under the investigations, the widget's **Usage** section lists the providers the running investigations use: the lead, worker, and reviewer harnesses, and those selected under **Team** for future threads. Each subscription window (for example the current session or the weekly limit) shows the percent used and the time until it resets, amber from 80% and red at the limit. **Limit reached** marks a provider on which a thread is paused. Usage comes from BB's provider accounts on the BB server. It refreshes every minute while research runs and immediately after a provider reports a limit. **Overview** shows the same panel for its investigation.

### Live views in threads

- **Floating progress widget:** on every screen, a small card lists each running investigation with its phase (Planning, Researching, Synthesizing, Final review), percent of tickets done, column counts, what each worker is doing, its health with **Pause**, **Resume**, or **Restart**, and provider usage. Click a title to open it. Drag the header to move the card, or collapse it to a single line. Investigations that publish while you watch stay listed until you dismiss them. The card is hidden when nothing is running.
- **Lead thread:** a board strip under the thread header shows column counts, a progress bar, and what each worker is doing. Expand it for the full board, the activity feed, and the latest review.
- **Worker threads:** the header shows the claimed ticket and the live Stagehand session, with a screenshot thumbnail.
- **In messages:** tool results return directives that agents place in their replies. BB renders them as live components: `::research-board` (board), `::research-ticket` (ticket card and history), `::stagehand` (browser card with URL, screenshot, read progress, or search results), and `::research-review` (verdict, lab pairing, and issues).

### Vault layout

| Note or folder | Contents |
| --- | --- |
| Home.md | Brief and links to assignments, topics, and indexes |
| Synthesis.md | Findings with source backlinks, open questions, or preliminary evidence |
| Source index.md | Browsable bibliography with domains and tags |
| Sources/ | One note per captured URL, with retrieval time, excerpt, findings, limitations and contributor links |
| Image gallery.md and Media/ | Locally stored images embedded with captions, source links and attribution. Created when the first image is saved. |
| Board.md | Tickets by column, with worker, result, sources, and lead review |
| Final review.md | Each review round's model, lab, verdict, and issues |
| Assignments/ | Lead, worker, and reviewer threads, BB thread IDs, status, and source links |
| Research log.md | Chronological record of the investigation |

The plugin owns these generated notes. Use additional notes or folders for personal annotations. SQLite in BB's plugin storage holds the research record. **Rebuild vault** regenerates the managed files after a disk error. Thread state is reconciled with BB when the plugin reloads. The server and agent host must be running for new research to execute.

### Browsing

Each read launches an isolated headless browser on the BB server and keeps a JPEG viewport screenshot for the live views. The newest 200 sessions per investigation are kept, and screenshots are not exported to the vault. It reads rendered page text and links in bounded chunks. A page must resolve to a public IPv4 address. Reads stay on the requested hostname. Open canonical destination URLs directly for cross-host redirects. Pages requiring authentication, third-party resources, PDF parsing, or human verification can require a different source. DuckDuckGo HTML provides default discovery. If it returns an empty result list or a challenge page, the plugin queries Wikipedia and labels those results as encyclopedia leads. An optional Browserbase key enables its search API. BB provider search and seed URLs can also supply leads.

Image discovery includes rendered images, responsive and lazy-loaded sources, direct image links, and social previews. Images may be hosted on a separate public CDN. Collection supports JPEG, PNG, WebP and GIF up to 8 MiB and 64 megapixels per file. Image bytes are stored in BB and can be restored by **Rebuild vault**.

### CLI

```sh
bb research start "Research question"
bb research list
bb research status <run-id>
bb research pause <run-id>
bb research resume <run-id>
bb research export <run-id>
```

Run `start` inside a BB project thread. Assigned agents can also call the research tools through the CLI. Their workflow and tool arguments are in [the research skill](skills/research/SKILL.md).

## Development

```sh
npm run typecheck
npm test
bb plugin types --check
bb plugin build
```

The nav panel, route-specific sidebar, thread panel tab, tagged live RPC reads, native agent tools, CLI, lifecycle listeners, background reconciliation, and secret settings use the public BB SDK. Plugin-owned controls use the vendored BB shadcn components. The public contracts are documented in the [BB plugin guide](https://getbb.app/plugin-guide) and [Stagehand v4 documentation](https://docs.stagehand.dev/v4/first-steps/introduction).
