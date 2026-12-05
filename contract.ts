import { z } from "zod";

export const brief = z.string().trim().min(1).max(4000);
const id = z.string().min(1).max(128);
export const member = z.object({
  id,
  threadId: id.nullable(),
  role: z.enum(["lead", "collector"]),
  task: brief,
  state: z.string(),
  detail: z.string(),
  observedAt: z.number(),
});
export const noteInput = z.object({
  sourceId: id,
  summary: z.string().trim().min(1).max(2400),
  limitation: z.string().trim().max(800),
  tags: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/)).max(8),
});
const note = noteInput
  .omit({ sourceId: true })
  .extend({ memberId: id, at: z.string() });
export const imageCandidate = z.object({
  url: z.string().url().max(4096),
  description: z.string().max(600),
});
export const saveImageInput = z.object({
  sourceId: id,
  url: imageCandidate.shape.url,
  caption: z.string().trim().min(1).max(600),
  credit: z.string().trim().max(400).default(""),
  rights: z.string().trim().max(400).default(""),
});
export const savedImage = saveImageInput.omit({ sourceId: true }).extend({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  format: z.enum(["jpg", "png", "webp", "gif"]),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  capturedAt: z.string(),
});
export type SavedImage = z.infer<typeof savedImage>;
export type ImageCandidate = z.infer<typeof imageCandidate>;
const source = z.object({
  id,
  url: z.string(),
  title: z.string(),
  excerpt: z.string(),
  capturedAt: z.string(),
  memberId: id,
  notes: z.array(note),
  images: z.array(savedImage).optional(),
});
export const reportInput = z.object({
  overview: z.string().trim().min(1).max(3200),
  findings: z
    .array(
      z.object({
        claim: z.string().trim().min(1).max(1600),
        sourceIds: z.array(id).min(1).max(12),
      }),
    )
    .min(1)
    .max(32),
  gaps: z.array(z.string().trim().min(1).max(800)).max(20),
});
export const summary = z.object({
  id,
  title: z.string(),
  projectId: id,
  createdAt: z.string(),
  updatedAt: z.string(),
  status: z.enum(["open", "published"]),
  sourceCount: z.number(),
  collectorCount: z.number(),
});
export const runSchema = summary.extend({
  brief,
  vault: z.string(),
  maxCollectors: z.number(),
  members: z.array(member),
  sources: z.array(source),
  log: z.array(z.object({ at: z.string(), text: z.string() })),
  report: reportInput.nullable(),
  exportError: z.string().nullable(),
});
export type Run = z.infer<typeof runSchema>;
export type Member = Run["members"][number];
export type Source = Run["sources"][number];
// Raw Markdown pages often have an empty browser title. Keep stored paths
// stable and use the document heading for citations and search.
export function sourceTitle(source: Pick<Source, "title" | "url" | "excerpt">) {
  const url = new URL(source.url);
  if (source.title && source.title !== url.hostname) return source.title;
  const heading = source.excerpt.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return (
    heading || url.pathname.split("/").filter(Boolean).pop() || url.hostname
  );
}
export const startInput = z.object({
  projectId: id,
  brief,
  maxCollectors: z.number().int().min(1).max(12),
});
const target = z.object({ runId: id, memberId: id });
export const contract = {
  list: {
    experimental_description: "List research investigations.",
    input: z.null(),
    output: z.array(summary),
    tags: () => ["runs"],
  },
  projects: {
    experimental_description: "List available BB projects.",
    input: z.null(),
    output: z.array(z.object({ id, name: z.string() })),
  },
  run: {
    experimental_description: "Inspect a research investigation.",
    input: z.object({ id }),
    output: runSchema.nullable(),
    tags: (p: { id: string }) => ["run-" + p.id],
  },
  discover_images: {
    experimental_description:
      "Find image candidates on a captured source page.",
    input: z.object({ runId: id, sourceId: id }),
    output: z.array(imageCandidate),
  },
  save_image: {
    experimental_description:
      "Save a discovered image with its caption and attribution to the investigation.",
    input: saveImageInput.extend({ runId: id }),
    output: savedImage,
  },
  membership: {
    experimental_description: "Find the investigation for a BB thread.",
    input: z.object({ threadId: id }),
    output: id.nullable(),
    tags: () => ["members"],
  },
  start: {
    experimental_description:
      "Start an investigation with a dedicated BB research lead.",
    input: startInput,
    output: id,
  },
  assign: {
    experimental_description: "Assign a question to a new collector thread.",
    input: z.object({ runId: id, task: brief }),
    output: id,
  },
  steer: {
    experimental_description: "Send a direction to an investigation member.",
    input: target.extend({ message: brief }),
    output: z.string(),
  },
  retry: {
    experimental_description: "Retry a failed thread launch.",
    input: target,
    output: id,
  },
  stop: {
    experimental_description: "Stop the selected research thread.",
    input: target,
    output: z.string(),
  },
  export: {
    experimental_description: "Regenerate the investigation vault.",
    input: z.object({ runId: id }),
    output: z.string(),
  },
};
