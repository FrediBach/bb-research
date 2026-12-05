import { resolve } from "import-meta-resolve";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { lookup } from "node:dns/promises";
import ipaddr from "ipaddr.js";
import { z } from "zod";
import type { Page } from "@browserbasehq/stagehand";

// BB loads server bundles from a runtime cache. Resolve Stagehand from the
// installation so its own import.meta.url still points to its Chrome extension.
export type BrowserOptions = {
  packageRoot: string;
  chromePath?: string;
  browserbaseKey?: string;
};
function sdk(options: BrowserOptions) {
  const parent = pathToFileURL(join(options.packageRoot, "package.json")).href;
  const entry = resolve("@browserbasehq/stagehand", parent);
  return import(entry) as Promise<typeof import("@browserbasehq/stagehand")>;
}
export function webUrl(value: string) {
  const url = new URL(value);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port ||
    !url.hostname.includes(".") ||
    url.hostname.endsWith(".local") ||
    url.hostname.endsWith(".localhost")
  ) {
    throw new Error("Use a public HTTP or HTTPS source URL.");
  }
  url.hash = "";
  return url;
}
async function withPage<T>(
  url: URL,
  options: BrowserOptions,
  signal: AbortSignal,
  read: (page: Page) => Promise<T>,
) {
  signal.throwIfAborted();
  const stagehand = await sdk(options);
  const addresses = await lookup(url.hostname, { all: true, family: 4 });
  if (
    !addresses.length ||
    addresses.some((a) => ipaddr.process(a.address).range() !== "unicast")
  ) {
    throw new Error("The source must resolve to a public internet address.");
  }
  // One fresh profile and one public origin per read. Pin Chrome to the IP
  // verified above, including subresources and subsequent DNS requests.
  const browser = await stagehand.localBrowser.launch({
    headless: true,
    chromiumSandbox: true,
    acceptDownloads: false,
    ...(options.chromePath?.trim()
      ? { executablePath: options.chromePath.trim() }
      : {}),
    args: [
      "--no-proxy-server",
      "--host-resolver-rules=MAP " +
        url.hostname +
        " " +
        addresses[0].address +
        ", MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
    ],
  });
  const close = () => {
    void browser.close().catch(() => {});
  };
  signal.addEventListener("abort", close, { once: true });
  let session:
    Awaited<ReturnType<typeof stagehand.Stagehand.create>> | undefined;
  try {
    signal.throwIfAborted();
    session = await stagehand.Stagehand.create({ browser });
    await browser.context.setDomainPolicy({ allowedDomains: [url.hostname] });
    const [page] = await browser.context.pages();
    const response = await page.goto(url.href, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
    if (response && !response.ok())
      throw new Error("Source returned HTTP " + response.status());
    const result = await read(page);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", close);
    try {
      await session?.close();
    } finally {
      await browser.close();
    }
  }
}

export async function readPage(
  raw: string,
  options: BrowserOptions,
  signal: AbortSignal,
  offset = 0,
) {
  const url = webUrl(raw);
  const result = await withPage(url, options, signal, (page) =>
    page.evaluate((start: number) => {
      const body =
        document.querySelector<HTMLElement>("article, main, [role=main]") ||
        document.body;
      const text = body.innerText.trim();
      return {
        title: document.title.slice(0, 240),
        url: location.href,
        text: text.slice(start, start + 14000),
        excerpt: text.slice(0, 700),
        total: text.length,
        links: Array.from(body.querySelectorAll<HTMLAnchorElement>("a[href]"))
          .filter((a) => a.innerText.trim() && /^https?:/.test(a.href))
          .slice(0, 24)
          .map((a) => ({
            title: a.innerText.trim().slice(0, 100),
            url: a.href.slice(0, 2048),
          })),
      };
    }, offset),
  );
  if (webUrl(result.url).hostname !== url.hostname || !result.text.trim())
    throw new Error("The source returned no readable text at this offset.");
  return {
    ...result,
    url: webUrl(result.url).href,
    title: result.title || url.hostname,
  };
}

export async function searchWeb(
  query: string,
  options: BrowserOptions,
  signal: AbortSignal,
) {
  if (options.browserbaseKey) {
    const { browserbase } = await sdk(options);
    const found = await browserbase.search({
      apiKey: options.browserbaseKey,
      query,
      numResults: 8,
    });
    signal.throwIfAborted();
    return found.results.map(({ url, title }) => ({ url, title }));
  }
  const url = new URL("https://html.duckduckgo.com/html/");
  url.searchParams.set("q", query);
  const results = await withPage(url, options, signal, (page) =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLAnchorElement>("a.result__a"))
        .slice(0, 8)
        .map((a) => {
          const href = new URL(a.href);
          return {
            title: a.innerText.slice(0, 240),
            url: href.searchParams.get("uddg") ?? href.href,
          };
        }),
    ),
  );
  if (results.length) return results;
  // A public search engine can serve a challenge instead of a result list.
  // Return clearly attributed encyclopedia leads from its public search API.
  const endpoint = new URL("https://en.wikipedia.org/w/api.php");
  endpoint.search = new URLSearchParams({
    action: "query",
    list: "search",
    srsearch: query,
    srlimit: "8",
    srprop: "",
    format: "json",
  }).toString();
  const response = await fetch(endpoint, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    headers: {
      "User-Agent": "bb-plugin-research/0.1 (Stagehand research desk)",
    },
  });
  if (response.ok) {
    const extracted = z
      .object({
        query: z.object({ search: z.array(z.object({ title: z.string() })) }),
      })
      .safeParse(await response.json());
    if (extracted.success && extracted.data.query.search.length) {
      return extracted.data.query.search.map(({ title }) => ({
        title,
        url:
          "https://en.wikipedia.org/wiki/" +
          encodeURIComponent(title.replaceAll(" ", "_")),
        discovery:
          "Wikipedia fallback; follow the article's references for primary sources.",
      }));
    }
  }
  throw new Error(
    "Web discovery and Wikipedia returned no usable leads. Try BB web search, a simpler query, or a source URL directly.",
  );
}
