import { describe, expect, it } from "vitest";
import { inspectImage, downloadImage } from "../media";

describe("image capture", () => {
  it("rejects active or unrecognized content", () => {
    expect(() =>
      inspectImage(
        Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>',
        ),
      ),
    ).toThrow();
    expect(() =>
      inspectImage(Buffer.from("<html>This is a sign-in page</html>")),
    ).toThrow();
  });
  it("refuses non-public image targets before opening a connection", async () => {
    for (const url of [
      "file:///tmp/poster.png",
      "http://127.0.0.1/poster.png",
      "https://name:password@example.com/image.jpg",
    ])
      await expect(
        downloadImage(url, new AbortController().signal),
      ).rejects.toThrow(/public/);
  });
});
