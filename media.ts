import { createHash } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import { imageSize } from "image-size";
import { publicAddress, webUrl } from "./browser";
import type { SavedImage } from "./contract";

const limit = 8 * 1024 * 1024;
export function inspectImage(bytes: Buffer) {
  const { type, width, height } = imageSize(bytes);
  if (
    !type ||
    !["jpg", "png", "webp", "gif"].includes(type) ||
    !width ||
    !height ||
    width * height > 64_000_000
  )
    throw new Error("Choose a JPEG, PNG, WebP or GIF within 64 megapixels.");
  return {
    format: type as SavedImage["format"],
    width,
    height,
    digest: createHash("sha256").update(bytes).digest("hex"),
  };
}

export async function downloadImage(raw: string, cancellation: AbortSignal) {
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(30000)]);
  let url = webUrl(raw);
  for (let redirects = 0; redirects <= 4; redirects++) {
    signal.throwIfAborted();
    const address = await publicAddress(url);
    const transport = url.protocol === "https:" ? https : http;
    // Preserve Host and TLS identity while pinning the connection to the
    // validated public address. Redirect targets undergo the same checks.
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      transport
        .get(
          url,
          {
            signal,
            family: 4,
            agent: false,
            lookup: (_host, _options, callback) => callback(null, address, 4),
            headers: {
              Accept: "image/jpeg,image/png,image/webp,image/gif",
              "User-Agent": "BB Research/0.1",
            },
          },
          resolve,
        )
        .once("error", reject);
    });
    try {
      if (
        [301, 302, 303, 307, 308].includes(res.statusCode ?? 0) &&
        res.headers.location
      ) {
        url = webUrl(new URL(res.headers.location, url).href);
        continue;
      }
      if (res.statusCode !== 200)
        throw new Error("Image server returned HTTP " + res.statusCode);
      if (Number(res.headers["content-length"]) > limit)
        throw new Error("Image exceeds 8 MiB.");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of res) {
        size += chunk.length;
        if (size > limit) throw new Error("Image exceeds 8 MiB.");
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      return { bytes, ...inspectImage(bytes) };
    } finally {
      res.destroy();
    }
  }
  throw new Error("Too many image redirects.");
}
