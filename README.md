# BB Research

Run an internet investigation as a team of BB threads and follow the evidence into an Obsidian vault. The research lead plans the work and writes the synthesis. Collectors read public pages through Stagehand v4 and attach findings, limitations, and topic tags to the sources they used.

## Install

Requires BB 0.51 with Plugin SDK 0.6.216 or compatible, Node 22.18 or later for development, and a local Chrome or Chromium executable on the **BB server machine**.

```sh
npm ci --include=dev
npm run build
bb plugin install .
```

Open **Research** in BB's navigation. Under Settings → Plugins → Research, optionally set the vault parent directory, Chrome executable, or Browserbase search API key. The default parent is `~/BB Research` on the BB server. Your BB provider handles research reasoning. Stagehand reads pages with its deterministic browser API and needs no separate model key.

## Run an investigation

1. Choose **New investigation**, select the BB project, enter a brief, and choose the maximum number of concurrent collector assignments. For example, ask “How do Obsidian's internal links and properties support a searchable literature review? Use the official help as the starting source.”
2. Open **Overview** to see the lead and collectors. Assign another question yourself, or let the lead delegate. Pick a thread in the sidebar, compose a direction or select a suggested focus, then choose **Send direction**. BB steers an active turn or starts a new turn in an idle thread. **Stop** interrupts the selected thread. The **Research** side-panel tab also exposes controls alongside a participating conversation.
3. For visual topics, collectors select representative images from the pages they read. Browse the **Image gallery** to enlarge posters or search by caption, creator, source, and tag. To add an image yourself, expand its record in **Source library**, choose **Find images**, then save it with a caption and any stated credit or rights. This also works on previously published investigations.
4. Search the **Source library** by title, domain, excerpt, finding, or tag. Expand a source to see its evidence and limitations. **Activity** records directions, assignments, reads, and thread transitions.
5. Open **Synthesis** for the lead's report. Each finding links to its source records. A new direction from the desk reopens a published investigation. The previous synthesis remains readable while the team works on a revision.
6. In Obsidian, use **Open folder as vault** on the directory shown under **Synthesis**. The vault updates during the investigation.

### Vault layout

| Note or folder | Contents |
| --- | --- |
| Home.md | Brief and links to assignments, topics, and indexes |
| Synthesis.md | Findings with source backlinks, open questions, or preliminary evidence |
| Source index.md | Browsable bibliography with domains and tags |
| Sources/ | One note per captured URL, with retrieval time, excerpt, findings, limitations and contributor links |
| Image gallery.md and Media/ | Locally stored images embedded with captions, source links and attribution. Created when the first image is saved. |
| Assignments/ | Collector and lead briefs, BB thread IDs, status, and source links |
| Research log.md | Chronological record of the investigation |

The plugin owns these generated notes. Use additional notes or folders for personal annotations. SQLite in BB's plugin storage holds the research record. **Rebuild vault** regenerates the managed files after a disk error. Thread state is reconciled with BB when the plugin reloads. The server and agent host must be running for new research to execute.

### Browsing

Each read launches an isolated headless browser on the BB server. It reads rendered page text and links in bounded chunks. A page must resolve to a public IPv4 address. Reads stay on the requested hostname. Open canonical destination URLs directly for cross-host redirects. Pages requiring authentication, third-party resources, PDF parsing, or human verification can require a different source. DuckDuckGo HTML provides default discovery. If it returns an empty result list or a challenge page, the plugin queries Wikipedia and labels those results as encyclopedia leads. An optional Browserbase key enables its search API. BB provider search and seed URLs can also supply leads.

Image discovery includes rendered images, responsive and lazy-loaded sources, direct image links, and social previews. Images may be hosted on a separate public CDN. Collection supports JPEG, PNG, WebP and GIF up to 8 MiB and 64 megapixels per file. Image bytes are stored in BB and can be restored by **Rebuild vault**.

### CLI

```sh
bb research start "Research question"
bb research list
bb research status <run-id>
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
