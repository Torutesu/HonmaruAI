import { expect, test, vi } from "vitest";
import { signFileUrl } from "../src/mediaToken.js";
import { serveMedia } from "../src/mediaWorker.js";

const now = Date.now();
const id = "f_000000000000000000000000";
const env = { MEDIA_ORIGIN: "https://media.example", MEDIA_SIGNING_KEYS: JSON.stringify({ test: "a".repeat(64) }) };
const metadata = { key: "fixture", size: 4, version: "one", httpEtag: '"one"' };
const url = (await signFileUrl(env, { orgId: "fixture", id, type: "application/pdf", name: "fixture.pdf" }, now)).url;
const request = () => new Request(url, { headers: { range: "bytes=1-2" } });

test("signed PDF ranges expose the exact span and ETag to browsers", async () => {
  const body = new Uint8Array([2, 3]);
  const get = vi.fn().mockResolvedValue({ ...metadata, body });
  const response = await serveMedia(request(), { ...env, MEDIA: { head: async () => metadata, get } }, now);
  expect(response.status).toBe(206);
  expect(response.headers.get("access-control-expose-headers")?.toLowerCase().split(/, */)).toEqual(expect.arrayContaining(["etag", "content-range"]));
  expect(response.headers.get("etag")).toBe(metadata.httpEtag);
  expect(response.headers.get("content-range")).toBe("bytes 1-2/4");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(body);
  expect(get).toHaveBeenCalledWith(metadata.key, { range: { offset: 1, length: 2 } });
});

test("a PDF overwritten between HEAD and GET does not send bytes under the old ETag", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream({ cancel });
  const MEDIA = { head: async () => metadata, get: async () => ({ ...metadata, version: "two", body }) };
  const response = await serveMedia(request(), { ...env, MEDIA }, now);
  expect(response.status).toBe(404);
  expect(cancel).toHaveBeenCalled();
  expect(response.headers.has("content-range")).toBe(false);
});

test("expired PDF range address performs no object reads", async () => {
  const head = vi.fn();
  const get = vi.fn();
  const response = await serveMedia(request(), { ...env, MEDIA: { head, get } }, now + 20 * 60_000);
  expect(response.status).toBe(404);
  expect(head).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
});
