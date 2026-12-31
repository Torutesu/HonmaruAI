import { fetchMock } from "./helpers/fetch-mock.js";
import { beforeEach, afterEach, expect, test } from "vitest";
import { linksIn, isPublicUrl, classifyLink, pickTrack, transcriptText, readLink, readLinks, linksBlock, supadataTranscript, readTextPrefix, sendableToReader } from "../src/links.js";

beforeEach(() => fetchMock.activate());
afterEach(() => fetchMock.assertNoPendingInterceptors());

test("the links in a message: distinct, trimmed, public only", () => {
  expect(linksIn("見て https://youtu.be/dQw4w9WgXcQ。あと https://x.com/jack/status/20）と https://youtu.be/dQw4w9WgXcQ")).toEqual([
    "https://youtu.be/dQw4w9WgXcQ", "https://x.com/jack/status/20",
  ]);
  expect(linksIn("http://localhost:8787/x http://192.168.1.2/a http://10.0.0.1 https://user:pw@example.com http://intranet/x")).toEqual([]);
  expect(isPublicUrl("https://example.com/a")).toBe(true);
  expect(isPublicUrl("ftp://example.com")).toBe(false);
});

test("each link knows its reader", () => {
  expect(classifyLink("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10")).toEqual({ kind: "youtube", id: "dQw4w9WgXcQ" });
  expect(classifyLink("https://youtube.com/shorts/abcdefghijk")).toEqual({ kind: "youtube", id: "abcdefghijk" });
  expect(classifyLink("https://m.youtube.com/live/abcdefghijk?si=x")).toEqual({ kind: "youtube", id: "abcdefghijk" });
  expect(classifyLink("https://vt.tiktok.com/ZS123/")).toEqual({ kind: "tiktok" });
  expect(classifyLink("https://twitter.com/jack/status/20?s=20")).toEqual({ kind: "x", user: "jack", id: "20" });
  expect(classifyLink("https://x.com/jack")).toEqual({ kind: "page" });
});

test("captions: the reader's language, the video's own over automatic, as plain text", () => {
  const tracks = [{ languageCode: "en", kind: "asr", baseUrl: "a" }, { languageCode: "en", baseUrl: "b" }, { languageCode: "ja", kind: "asr", baseUrl: "c" }];
  expect(pickTrack(tracks, "en").baseUrl).toBe("b");
  expect(pickTrack(tracks, "ja").baseUrl).toBe("c");
  expect(pickTrack(tracks, "fr").baseUrl).toBe("b");
  expect(pickTrack([], "en")).toBe(null);
  expect(transcriptText('<transcript><text start="0" dur="1">Hello &amp;amp; welcome</text><text start="1">Hello &amp;amp; welcome</text><text start="2">to the show</text></transcript>'))
    .toBe("Hello & welcome to the show");
  expect(transcriptText('<timedtext><body><p t="0" d="1"><s>Rock</s><s> on</s></p></body></timedtext>')).toBe("Rock on");
});

test("a YouTube video: title, description and what is said in it", async () => {
  const yt = fetchMock.get("https://www.youtube.com");
  yt.intercept({ path: /^\/oembed\?/, method: "GET" }).reply(200, { title: "Coffee 101", author_name: "Bean TV" });
  yt.intercept({ path: "/watch?v=abcdefghijk", method: "GET" }).reply(200, '<script>ytcfg.set({"INNERTUBE_API_KEY": "KEY123"})</script>');
  let asked;
  yt.intercept({ path: "/youtubei/v1/player?key=KEY123", method: "POST" }).reply(200, (opts) => {
    asked = JSON.parse(opts.body);
    return {
      videoDetails: { title: "Coffee 101", author: "Bean TV", lengthSeconds: "754", viewCount: "12000", shortDescription: "How to brew." },
      captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: "en", baseUrl: "https://www.youtube.com/api/timedtext?v=abcdefghijk&lang=en&fmt=srv3" }] } },
    };
  });
  yt.intercept({ path: "/api/timedtext?v=abcdefghijk&lang=en", method: "GET" }).reply(200, '<transcript><text start="0">Grind fresh.</text><text start="2">Water at 93 degrees.</text></transcript>');
  const read = await readLink("https://youtu.be/abcdefghijk", { language: "en" });
  expect(asked).toMatchObject({ videoId: "abcdefghijk", context: { client: { clientName: "ANDROID" } } });
  expect(read).toEqual({
    url: "https://youtu.be/abcdefghijk", kind: "youtube", title: "Coffee 101", author: "Bean TV",
    meta: "12:34, 12,000 views", text: "How to brew.", transcript: "Grind fresh. Water at 93 degrees.",
  });
});

test("a YouTube video whose player is refused still has its title", async () => {
  const yt = fetchMock.get("https://www.youtube.com");
  yt.intercept({ path: /^\/oembed\?/, method: "GET" }).reply(200, { title: "Coffee 101", author_name: "Bean TV" });
  yt.intercept({ path: "/watch?v=abcdefghijk", method: "GET" }).reply(429, "no");
  yt.intercept({ path: "/youtubei/v1/player", method: "POST" }).reply(403, {});
  const read = await readLink("https://www.youtube.com/watch?v=abcdefghijk");
  expect(read).toMatchObject({ kind: "youtube", title: "Coffee 101", author: "Bean TV", transcript: "" });
  expect(linksBlock([read])).toContain("Transcript: could not be read");
  expect(linksBlock([read])).toContain("search the web now");
});

test("a TikTok: its caption and who posted it", async () => {
  fetchMock.get("https://www.tiktok.com").intercept({ path: /^\/oembed\?url=/, method: "GET" })
    .reply(200, { title: "Latte art in 10s #coffee", author_name: "Barista Ken", author_unique_id: "ken" });
  expect(await readLink("https://www.tiktok.com/@ken/video/7300000000000000000")).toMatchObject({
    kind: "tiktok", author: "Barista Ken @ken", text: "Latte art in 10s #coffee",
  });
});

test("a post on X: its text, author and numbers, by FxTwitter or else the embed", async () => {
  fetchMock.get("https://api.fxtwitter.com").intercept({ path: "/jack/status/20", method: "GET" }).reply(200, {
    code: 200,
    tweet: { text: "just setting up my twttr", author: { name: "jack", screen_name: "jack" }, created_at: "Tue Mar 21 20:50:14 +0000 2006", likes: 300000, retweets: 120000, replies: 10000, views: null },
  });
  const read = await readLink("https://x.com/jack/status/20?s=20");
  expect(read).toMatchObject({ kind: "x", author: "jack (@jack)", text: "just setting up my twttr" });
  expect(read.meta).toBe("Tue Mar 21 20:50:14 +0000 2006, 300000 likes, 120000 reposts, 10000 replies");

  fetchMock.get("https://api.fxtwitter.com").intercept({ path: "/jack/status/21", method: "GET" }).reply(404, { code: 404 });
  fetchMock.get("https://publish.twitter.com").intercept({ path: /^\/oembed\?/, method: "GET" })
    .reply(200, { author_name: "jack", html: "<blockquote><p>hello<br>world &amp; more</p></blockquote>" });
  expect(await readLink("https://twitter.com/jack/status/21")).toMatchObject({ kind: "x", author: "jack", text: "hello\nworld & more" });
});

test("any other page: Jina Reader's text, or the page's own when the reader cannot", async () => {
  fetchMock.get("https://r.jina.ai").intercept({ path: "/https://blog.example.com/a", method: "GET" })
    .reply(200, "Title: Pour-over guide\n\nURL Source: https://blog.example.com/a\n\nMarkdown Content:\n# Pour-over\nUse a 1:16 ratio.");
  expect(await readLink("https://blog.example.com/a")).toMatchObject({ kind: "page", title: "Pour-over guide", text: "# Pour-over\nUse a 1:16 ratio." });

  fetchMock.get("https://r.jina.ai").intercept({ path: "/https://shop.example.com/b", method: "GET" }).reply(429, "slow down");
  fetchMock.get("https://shop.example.com").intercept({ path: "/b", method: "GET" }).reply(200,
    '<html><head><title>Beans &amp; Co</title><meta name="description" content="Fresh beans"></head><body><script>x()</script><p>Ethiopia, 250g</p></body></html>',
    { headers: { "content-type": "text/html; charset=utf-8" } });
  expect(await readLink("https://shop.example.com/b")).toMatchObject({ kind: "page", title: "Beans & Co", text: "Fresh beans\nBeans & Co Ethiopia, 250g" });
});

test("what could not be read is left out, never thrown", async () => {
  fetchMock.get("https://r.jina.ai").intercept({ path: "/https://down.example.com/", method: "GET" }).replyWithError(new Error("boom"));
  fetchMock.get("https://down.example.com").intercept({ path: "/", method: "GET" }).reply(500, "x");
  expect(await readLinks(["https://down.example.com/", "http://localhost/x"])).toEqual([]);
  expect(linksBlock([])).toBe("");
});

test("a YouTube video YouTube will not give a server: Supadata reads its words", async () => {
  const yt = fetchMock.get("https://www.youtube.com");
  yt.intercept({ path: /^\/oembed\?/, method: "GET" }).reply(200, { title: "Coffee 101", author_name: "Bean TV" });
  yt.intercept({ path: "/watch?v=abcdefghijk", method: "GET" }).reply(200, "Sign in to confirm you're not a bot");
  let asked;
  fetchMock.get("https://api.supadata.ai").intercept({ path: /^\/v1\/transcript\?/, method: "GET" }).reply(200, (opts) => {
    asked = opts;
    return { content: "Grind fresh. Water at 93 degrees.", lang: "en", availableLangs: ["en"] };
  });
  const read = await readLink("https://youtu.be/abcdefghijk", { language: "ja", env: { SUPADATA_API_KEY: "sd-key" } });
  expect(read).toMatchObject({ kind: "youtube", title: "Coffee 101", transcript: "Grind fresh. Water at 93 degrees.", transcriptSource: "supadata" });
  expect(asked.path).toContain("url=https%3A%2F%2Fyoutu.be%2Fabcdefghijk");
  expect(asked.path).toContain("lang=ja");
  expect(asked.headers["x-api-key"]).toBe("sd-key");
  expect(linksBlock([read])).toContain("Transcript:\nGrind fresh.");
});

test("a long video is a Supadata job, asked again until it is done", async () => {
  const sd = fetchMock.get("https://api.supadata.ai");
  sd.intercept({ path: /^\/v1\/transcript\?/, method: "GET" }).reply(202, { jobId: "job-1" });
  sd.intercept({ path: "/v1/transcript/job-1", method: "GET" }).reply(200, { status: "completed", content: [{ text: "Part one." }, { text: "Part two." }] });
  expect(await supadataTranscript("https://youtu.be/abcdefghijk", "en", "k")).toBe("Part one. Part two.");
});

test("without Supadata, Gemini watches a YouTube video and writes down what it says", async () => {
  const yt = fetchMock.get("https://www.youtube.com");
  yt.intercept({ path: /^\/oembed\?/, method: "GET" }).reply(200, { title: "Coffee 101", author_name: "Bean TV" });
  yt.intercept({ path: "/watch?v=abcdefghijk", method: "GET" }).reply(429, "no");
  let asked;
  fetchMock.get("https://generativelanguage.googleapis.com").intercept({ path: /generateContent$/, method: "POST" }).reply(200, (opts) => {
    asked = JSON.parse(opts.body);
    return { candidates: [{ content: { parts: [{ text: "[00:00] Grind fresh." }] } }] };
  });
  const read = await readLink("https://www.youtube.com/watch?v=abcdefghijk", { env: { GEMINI_API_KEY: "g" } });
  expect(asked.contents[0].parts[0]).toEqual({ file_data: { file_uri: "https://www.youtube.com/watch?v=abcdefghijk" } });
  expect(asked.generationConfig.mediaResolution).toBe("MEDIA_RESOLUTION_LOW");
  expect(read).toMatchObject({ transcript: "[00:00] Grind fresh.", transcriptSource: "gemini" });
  expect(linksBlock([read])).toContain("written down by a model that watched the video");
});

// A public page could answer with a redirect to a private address, and the
// Worker followed it; "127.0.0.1." with a trailing dot was let through.
test("addresses that are not the open web are refused, however they are written", () => {
  for (const bad of ["http://127.0.0.1./", "http://localhost./x", "http://169.254.169.254/latest/meta-data", "http://0.0.0.0/", "http://2130706433/",
    "http://printer.lan/", "http://router.home.arpa/", "http://buildbox.corp/", "http://nas.home/", "http://intranet.intranet/",
    "http://printer.localdomain/", "http://service.private/", "http://224.0.0.1/", "http://198.18.0.1/", "http://[::1]/",
    "http://192.0.2.1/", "http://192.88.99.1/", "http://198.51.100.1/", "http://203.0.113.1/"]) {
    expect(isPublicUrl(bad), bad).toBe(false);
  }
  expect(isPublicUrl("https://93.184.216.34/")).toBe(true);
  expect(isPublicUrl("https://192.0.3.1/")).toBe(true);
  expect(isPublicUrl("https://198.51.101.1/")).toBe(true);
});

test("a redirect to a private address is not followed", async () => {
  const { publicFetch } = await import("../src/links.js");
  fetchMock.get("https://public.example.com").intercept({ path: "/go", method: "GET" }).reply(302, "", { headers: { location: "http://169.254.169.254/latest/meta-data" } });
  await expect(publicFetch("https://public.example.com/go")).rejects.toThrow(/public/);
  fetchMock.get("https://public.example.com").intercept({ path: "/hop", method: "GET" }).reply(301, "", { headers: { location: "/there" } });
  fetchMock.get("https://public.example.com").intercept({ path: "/there", method: "GET" }).reply(200, "ok");
  const { res, url } = await publicFetch("https://public.example.com/hop");
  expect(res.status).toBe(200);
  expect(url).toBe("https://public.example.com/there");
});

test("public fetch blocks HTTPS downgrade redirects", async () => {
  const { publicFetch } = await import("../src/links.js");
  fetchMock.get("https://secure.example.com").intercept({ path: "/downgrade", method: "GET" })
    .reply(302, "", { headers: { location: "http://plain.example.net/next" } });
  await expect(publicFetch("https://secure.example.com/downgrade")).rejects.toThrow(/cannot downgrade/i);
});

test("public fetch strips credentials when a redirect changes origin", async () => {
  const { publicFetch } = await import("../src/links.js");
  fetchMock.get("https://source.example.com").intercept({ path: "/redirect", method: "GET" })
    .reply(302, "", { headers: { location: "https://target.example.net/final" } });
  fetchMock.get("https://target.example.net").intercept({ path: "/final", method: "GET", headers: (headers) =>
    !headers.authorization && !headers.cookie && !headers["proxy-authorization"],
  }).reply(200, "ok");
  const { res, url } = await publicFetch("https://source.example.com/redirect", {
    headers: { Authorization: "Bearer secret", Cookie: "sid=secret", "Proxy-Authorization": "Basic secret", Accept: "text/html" },
  });
  expect(res.status).toBe(200);
  expect(url).toBe("https://target.example.net/final");
});

test("a page that never stops sending is read only up to the limit", async () => {
  let pulled = 0;
  const endless = new ReadableStream({ pull(c) { pulled += 1; c.enqueue(new TextEncoder().encode("a".repeat(64 * 1024))); } });
  const text = await readTextPrefix(new Response(endless, { headers: { "content-type": "text/html" } }), 200_000);
  expect(text.length).toBe(200_000);
  expect(pulled).toBeLessThan(10);
});

test("a link that is its own key is not handed to an outside reader", () => {
  expect(sendableToReader("https://example.com/post?id=3")).toBe(true);
  for (const url of [
    "https://app.honmaruai.com/#/join?code=abc",
    "https://tiktokforwork.torubj0904.workers.dev/files/f_1?e=1&s=abc",
    "https://bucket.s3.amazonaws.com/x?X-Amz-Signature=abc",
    "https://example.com/reset?token=abc",
  ]) expect(sendableToReader(url)).toBe(false);
});
